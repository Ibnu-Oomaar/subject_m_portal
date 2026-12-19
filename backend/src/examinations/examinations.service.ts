import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { randomUUID } from 'node:crypto';
import { DataSource } from 'typeorm';
import { AcademicYear } from '../academic-years/academic-year.entity';
import { AppError, Errors } from '../common/errors';
import type { AuthContext, ResultState } from '../common/types';
import { TERM_LABELS } from '../common/types';
import { PostgresStateService } from '../database/postgres-state.service';
import { percentOf, summarize } from '../results/calculations';
import { Section } from '../sections/section.entity';
import { AuditService } from '../security/audit.service';
import { StudentsService } from '../students/students.service';
import { TeacherScopeService } from '../teachers/teachers.service';
import { ExamMark } from './exam-mark.entity';
import { Examination } from './examination.entity';
import { parseExamFile } from './exam-import-parser';
import { isValidStudentId, normalizeStudentId } from '../students/students.service';

export interface ExaminationView {
  id: string;
  academicYearId: string;
  sectionId: string;
  sectionLabel: string;
  term: number;
  termLabel: string;
  name: string;
  maxMarks: number;
  examDate: string | null;
  enrolled: number;
  entered: number;
  finalized: number;
  missing: number;
  /** missing = nothing entered · partial = some students still missing · entered = all entered · finalized = all locked */
  state: ResultState;
}

interface ExamRow {
  id: string;
  academic_year_id: string;
  section_id: string;
  section_label: string;
  term: number;
  name: string;
  max_marks: string;
  exam_date: string | null;
  enrolled: string;
  entered: string;
  finalized: string;
}

const EXAM_SQL = `
  SELECT x.id, x.academic_year_id, x.section_id, sec.label AS section_label, x.term, x.name, x.max_marks,
         to_char(x.exam_date, 'YYYY-MM-DD') AS exam_date,
         (SELECT count(*) FROM enrollments e WHERE e.academic_year_id = x.academic_year_id AND e.section_id = x.section_id) AS enrolled,
         (SELECT count(*) FROM exam_marks m WHERE m.examination_id = x.id) AS entered,
         (SELECT count(*) FROM exam_marks m WHERE m.examination_id = x.id AND m.status = 'finalized') AS finalized
    FROM examinations x JOIN sections sec ON sec.id = x.section_id`;

function toView(r: ExamRow): ExaminationView {
  const enrolled = Number(r.enrolled);
  const entered = Number(r.entered);
  const finalized = Number(r.finalized);
  const state: ResultState =
    entered === 0 ? 'missing' : entered < enrolled ? 'partial' : finalized === enrolled ? 'finalized' : 'entered';
  return {
    id: r.id,
    academicYearId: r.academic_year_id,
    sectionId: r.section_id,
    sectionLabel: r.section_label,
    term: r.term,
    termLabel: TERM_LABELS[r.term as 1 | 2 | 3],
    name: r.name,
    maxMarks: Number(r.max_marks),
    examDate: r.exam_date,
    enrolled,
    entered,
    finalized,
    missing: Math.max(enrolled - entered, 0),
    state,
  };
}

export interface CreateExamInput {
  academicYearId: string;
  sectionIds: string[];
  term: number;
  name: string;
  maxMarks: number;
  examDate?: string | null;
}

@Injectable()
export class ExaminationsService {
  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly scope: TeacherScopeService,
    private readonly students: StudentsService,
    private readonly audit: AuditService,
    private readonly state: PostgresStateService,
  ) {}

  async list(auth: AuthContext, q: { academicYearId: string; sectionId?: string; term?: number }): Promise<ExaminationView[]> {
    const sectionIds = await this.scope.resolveSections(auth, q.sectionId);
    const params: unknown[] = [q.academicYearId, sectionIds];
    let where = 'x.academic_year_id = $1 AND x.section_id = ANY($2::uuid[])';
    if (q.term) {
      params.push(q.term);
      where += ` AND x.term = $${params.length}`;
    }
    const rows: ExamRow[] = await this.dataSource.query(
      `${EXAM_SQL} WHERE ${where} ORDER BY x.term, sec.label, x.exam_date NULLS LAST, x.name`,
      params,
    );
    return rows.map(toView);
  }

  /** Loads one examination the caller may access (404 if it does not exist, 403 if the section is not theirs). */
  async getAccessible(auth: AuthContext, id: string): Promise<ExaminationView> {
    const [row]: ExamRow[] = await this.dataSource.query(`${EXAM_SQL} WHERE x.id = $1`, [id]);
    if (!row) throw Errors.notFound('Examination');
    await this.scope.assertSection(auth, row.section_id);
    return toView(row);
  }

  /** One examination per selected section, all in a single transaction. */
  async create(auth: AuthContext, input: CreateExamInput): Promise<ExaminationView[]> {
    for (const sectionId of input.sectionIds) await this.scope.assertSection(auth, sectionId);
    const created = await this.dataSource.transaction(async (m) => {
      const year = await m.findOneBy(AcademicYear, { id: input.academicYearId });
      if (!year) throw Errors.notFound('Academic year');
      if (year.status === 'closed') {
        throw Errors.conflict('This academic year is closed. Examinations can no longer be created in it.', undefined, 'ACADEMIC_YEAR_CLOSED');
      }
      const duplicates: Array<{ label: string }> = await m.query(
        `SELECT sec.label FROM examinations x JOIN sections sec ON sec.id = x.section_id
          WHERE x.academic_year_id = $1 AND x.section_id = ANY($2::uuid[]) AND x.term = $3 AND lower(x.name) = lower($4)`,
        [year.id, input.sectionIds, input.term, input.name],
      );
      if (duplicates.length) {
        throw Errors.duplicate(`"${input.name}" already exists for ${TERM_LABELS[input.term as 1 | 2 | 3]} in: ${duplicates.map((d) => d.label).join(', ')}.`, {
          sections: duplicates.map((d) => d.label),
        });
      }
      const batchId = randomUUID();
      const ids: string[] = [];
      for (const sectionId of input.sectionIds) {
        const exam = await m.save(
          Examination,
          m.create(Examination, {
            academicYearId: year.id,
            sectionId,
            term: input.term,
            name: input.name,
            maxMarks: input.maxMarks,
            examDate: input.examDate ?? null,
            createdById: auth.userId,
          }),
        );
        ids.push(exam.id);
        const section = await m.findOneByOrFail(Section, { id: sectionId });
        await this.audit.log(m, {
          actor: auth,
          action: 'examination.create',
          entityType: 'examination',
          entityId: exam.id,
          batchId,
          academicYearId: year.id,
          sectionId,
          after: { name: input.name, term: input.term, maxMarks: input.maxMarks, examDate: input.examDate ?? null },
          context: { sectionLabel: section.label, examName: input.name, term: input.term, academicYear: year.label },
        });
      }
      return ids;
    });
    await this.state.invalidate(`year:${input.academicYearId}`);
    const rows: ExamRow[] = await this.dataSource.query(`${EXAM_SQL} WHERE x.id = ANY($1::uuid[]) ORDER BY sec.label`, [created]);
    return rows.map(toView);
  }

  async previewImport(
    auth: AuthContext,
    fileName: string,
    buffer: Buffer,
    input: { academicYearId: string; sectionId: string; term: number; name: string; maxMarks: number; examDate?: string | null },
  ) {
    await this.scope.assertSection(auth, input.sectionId);
    const [year] = (await this.dataSource.query(`SELECT id, label, status FROM academic_years WHERE id = $1`, [input.academicYearId])) as Array<{
      id: string;
      label: string;
      status: 'planned' | 'active' | 'closed';
    }>;
    if (!year) throw Errors.notFound('Academic year');
    if (year.status === 'closed') throw Errors.conflict('This academic year is closed. Examination results cannot be imported into it.', undefined, 'ACADEMIC_YEAR_CLOSED');

    const parsed = await parseExamFile(fileName, buffer);
    const ids = [...new Set(parsed.rows.map((r) => normalizeStudentId(r.studentId)).filter((id) => isValidStudentId(id)))];
    const enrollments: Array<{ enrollment_id: string; student_id: string; full_name: string; mark: string | null; version: number; status: string | null }> = ids.length
      ? await this.dataSource.query(
          `SELECT e.id AS enrollment_id, s.student_id, s.full_name, m.marks AS mark, coalesce(m.version, 0) AS version, m.status
             FROM enrollments e
             JOIN students s ON s.id = e.student_id
             LEFT JOIN examinations x ON x.academic_year_id = $2 AND x.section_id = $1 AND x.term = $4 AND lower(x.name) = lower($3)
             LEFT JOIN exam_marks m ON m.enrollment_id = e.id AND m.examination_id = x.id
            WHERE e.academic_year_id = $2 AND e.section_id = $1 AND s.student_id = ANY($5::text[])`,
          [input.sectionId, input.academicYearId, input.name, input.term, ids],
        )
      : [];
    const byId = new Map(enrollments.map((r) => [r.student_id, r]));

    const repeated = new Map<string, number[]>();
    for (const row of parsed.rows) {
      const id = normalizeStudentId(row.studentId);
      if (id) repeated.set(id, [...(repeated.get(id) ?? []), row.rowNumber]);
    }

    const plan: Array<{ enrollmentId: string; marks: number; version: number }> = [];
    const rows = parsed.rows.map((row) => {
      const studentId = normalizeStudentId(row.studentId);
      const issues: Array<{ severity: 'error' | 'warning'; code: string; field?: string; message: string }> = [];
      if (!studentId) issues.push({ severity: 'error', code: 'MISSING_STUDENT_ID', field: 'Student ID', message: 'Student ID is missing.' });
      else if (!isValidStudentId(studentId)) issues.push({ severity: 'error', code: 'INVALID_STUDENT_ID', field: 'Student ID', message: `"${row.studentId}" is not a valid Student ID.` });
      if ((repeated.get(studentId) ?? []).length > 1) issues.push({ severity: 'error', code: 'DUPLICATE_STUDENT_ID', field: 'Student ID', message: `Student ID ${studentId} appears more than once in this file.` });

      const marks = Number(row.marks);
      if (row.marks === '') issues.push({ severity: 'error', code: 'MISSING_MARKS', field: 'Marks', message: 'Mark is missing; this student will remain Missing.' });
      else if (!Number.isFinite(marks)) issues.push({ severity: 'error', code: 'INVALID_MARKS', field: 'Marks', message: 'Marks must be a number.' });
      else if (marks < 0) issues.push({ severity: 'error', code: 'NEGATIVE_MARKS', field: 'Marks', message: 'Marks cannot be negative.' });
      else if (marks > input.maxMarks) issues.push({ severity: 'error', code: 'MARKS_TOO_HIGH', field: 'Marks', message: `Marks cannot exceed ${input.maxMarks}.` });
      else if (Math.round(marks * 100) / 100 !== marks) issues.push({ severity: 'error', code: 'INVALID_DECIMAL', field: 'Marks', message: 'Use at most two decimal places.' });

      const enrollment = studentId ? byId.get(studentId) : undefined;
      if (studentId && isValidStudentId(studentId) && !enrollment) issues.push({ severity: 'error', code: 'STUDENT_NOT_IN_SECTION', field: 'Student ID', message: `Student ${studentId} is not enrolled in this section.` });
      if (row.fullName && enrollment && row.fullName.toLowerCase() !== enrollment.full_name.toLowerCase()) {
        issues.push({ severity: 'warning', code: 'NAME_DIFFERS', field: 'Student Name', message: `The file name differs from "${enrollment.full_name}".` });
      }
      if (enrollment?.status === 'finalized') issues.push({ severity: 'error', code: 'MARK_FINALIZED', field: 'Marks', message: 'This student already has a finalized mark; use a correction instead.' });

      const hasError = issues.some((issue) => issue.severity === 'error');
      if (!hasError && enrollment && Number.isFinite(marks)) plan.push({ enrollmentId: enrollment.enrollment_id, marks, version: enrollment.version });
      return {
        rowNumber: row.rowNumber,
        studentId: row.studentId,
        fullName: enrollment?.full_name ?? row.fullName,
        marks: row.marks,
        action: enrollment?.mark !== null && enrollment?.mark !== undefined ? 'update' : 'enter',
        status: hasError ? 'error' : 'ready',
        issues,
      };
    });

    const [existingExam] = (await this.dataSource.query(
      `SELECT id, max_marks FROM examinations WHERE academic_year_id = $1 AND section_id = $2 AND term = $3 AND lower(name) = lower($4)`,
      [input.academicYearId, input.sectionId, input.term, input.name],
    )) as Array<{ id: string; max_marks: string }>;
    if (existingExam && Number(existingExam.max_marks) !== input.maxMarks) {
      throw Errors.conflict(
        `An examination named "${input.name}" already exists with a maximum of ${Number(existingExam.max_marks)}. Use that maximum to add or update results.`,
        { examinationId: existingExam.id, maxMarks: Number(existingExam.max_marks) },
        'EXAMINATION_MAX_MISMATCH',
      );
    }

    const token = randomUUID();
    await this.state.setJson(`exam-import:${token}`, {
      teacherId: auth.userId,
      fileName,
      academicYearId: input.academicYearId,
      sectionId: input.sectionId,
      term: input.term,
      name: input.name,
      maxMarks: input.maxMarks,
      examDate: input.examDate ?? null,
      examinationId: existingExam?.id ?? null,
      rows: plan,
      errorCount: rows.filter((row) => row.status === 'error').length,
    }, 30 * 60);

    return {
      token,
      expiresInSeconds: 30 * 60,
      fileName,
      columns: { recognised: parsed.recognised, ignored: parsed.ignoredHeaders },
      summary: {
        totalRows: rows.length,
        importable: plan.length,
        updates: rows.filter((row) => row.status === 'ready' && row.action === 'update').length,
        withErrors: rows.filter((row) => row.status === 'error').length,
        withWarnings: rows.filter((row) => row.issues.some((issue) => issue.severity === 'warning')).length,
      },
      existingExamination: !!existingExam,
      rows,
    };
  }

  async commitImport(auth: AuthContext, token: string, skipInvalid: boolean) {
    const lock = await this.state.acquireLock(`exam-import:lock:${token}`, 120);
    if (!lock) throw Errors.conflict('This examination import is already being saved.', undefined, 'IMPORT_IN_PROGRESS');
    try {
      const plan = await this.state.getJson<{
        teacherId: string;
        fileName: string;
        academicYearId: string;
        sectionId: string;
        term: number;
        name: string;
        maxMarks: number;
        examDate: string | null;
        examinationId: string | null;
        rows: Array<{ enrollmentId: string; marks: number; version: number }>;
        errorCount: number;
      }>(`exam-import:${token}`);
      if (!plan || plan.teacherId !== auth.userId) throw Errors.conflict('This import preview has expired or was already saved. Upload the file again.', undefined, 'IMPORT_EXPIRED');
      if (plan.errorCount > 0 && !skipInvalid) throw Errors.conflict(`${plan.errorCount} row(s) have errors. Fix the file or confirm that invalid rows should be skipped.`, { errorCount: plan.errorCount }, 'IMPORT_HAS_ERRORS');
      if (!plan.rows.length) throw Errors.conflict('There are no valid rows to import.', undefined, 'NOTHING_TO_IMPORT');

      await this.scope.assertSection(auth, plan.sectionId);
      const result = await this.dataSource.transaction(async (m) => {
        const year = await m.findOneBy(AcademicYear, { id: plan.academicYearId });
        if (!year) throw Errors.notFound('Academic year');
        if (year.status === 'closed') throw Errors.conflict('This academic year is closed.', undefined, 'ACADEMIC_YEAR_CLOSED');
        let exam = await m
          .createQueryBuilder(Examination, 'x')
          .setLock('pessimistic_write')
          .where('x.academicYearId = :yearId AND x.sectionId = :sectionId AND x.term = :term AND lower(x.name) = lower(:name)', {
            yearId: plan.academicYearId,
            sectionId: plan.sectionId,
            term: plan.term,
            name: plan.name,
          })
          .getOne();
        if (exam && exam.maxMarks !== plan.maxMarks) {
          throw Errors.conflict('The examination maximum changed after preview. Preview the file again.', undefined, 'IMPORT_STALE');
        }
        const isNewExam = !exam;
        if (!exam) {
          exam = await m.save(
            Examination,
            m.create(Examination, {
              academicYearId: plan.academicYearId,
              sectionId: plan.sectionId,
              term: plan.term,
              name: plan.name,
              maxMarks: plan.maxMarks,
              examDate: plan.examDate,
              createdById: auth.userId,
            }),
          );
        }
        const expectedExamId = plan.examinationId ?? null;
        if (expectedExamId !== exam.id && (expectedExamId !== null || !isNewExam)) {
          throw Errors.conflict('The examination changed after preview. Preview the file again before importing.', undefined, 'IMPORT_STALE');
        }

        const batchId = randomUUID();
        const existingMarks = plan.rows.length
          ? await m
              .createQueryBuilder(ExamMark, 'k')
              .setLock('pessimistic_write')
              .where('k.examinationId = :examId AND k.enrollmentId IN (:...ids)', {
                examId: exam.id,
                ids: plan.rows.map((row) => row.enrollmentId),
              })
              .getMany()
          : [];
        const marksByEnrollment = new Map(existingMarks.map((mark) => [mark.enrollmentId, mark]));
        let created = 0;
        let updated = 0;
        let unchanged = 0;
        for (const row of plan.rows) {
          const current = marksByEnrollment.get(row.enrollmentId);
          if ((current?.version ?? 0) !== row.version || current?.status === 'finalized') {
            throw Errors.conflict('Some results changed after preview. Preview the file again before importing.', undefined, 'IMPORT_STALE');
          }
          if (current) {
            if (current.marks === row.marks) {
              unchanged++;
              continue;
            }
            await m.update(ExamMark, { id: current.id }, { marks: row.marks, version: current.version + 1, updatedById: auth.userId });
            await this.audit.log(m, {
              actor: auth,
              action: 'exam_mark.update',
              entityType: 'exam_mark',
              entityId: current.id,
              batchId,
              academicYearId: plan.academicYearId,
              sectionId: plan.sectionId,
              before: { marks: current.marks },
              after: { marks: row.marks },
              context: { examName: plan.name, term: plan.term, academicYear: year.label, source: 'import' },
            });
            updated++;
          } else {
            const mark = await m.save(
              ExamMark,
              m.create(ExamMark, {
                examinationId: exam.id,
                enrollmentId: row.enrollmentId,
                marks: row.marks,
                status: 'entered',
                version: 1,
                updatedById: auth.userId,
              }),
            );
            await this.audit.log(m, {
              actor: auth,
              action: 'exam_mark.create',
              entityType: 'exam_mark',
              entityId: mark.id,
              batchId,
              academicYearId: plan.academicYearId,
              sectionId: plan.sectionId,
              after: { marks: row.marks },
              context: { examName: plan.name, term: plan.term, academicYear: year.label, source: 'import' },
            });
            created++;
          }
        }
        const section = await m.findOneByOrFail(Section, { id: plan.sectionId });
        await this.audit.log(m, {
          actor: auth,
          action: isNewExam ? 'examination.import' : 'examination.results_import',
          entityType: 'examination',
          entityId: exam.id,
          batchId,
          academicYearId: plan.academicYearId,
          sectionId: plan.sectionId,
          after: { name: plan.name, term: plan.term, maxMarks: plan.maxMarks, createdMarks: created, updatedMarks: updated, unchangedMarks: unchanged, skippedRows: plan.errorCount, fileName: plan.fileName },
          context: { sectionLabel: section.label, examName: plan.name, term: plan.term, academicYear: year.label, fileName: plan.fileName },
        });
        return { exam, created, updated, unchanged };
      });
      await this.state.delete(`exam-import:${token}`);
      await this.state.invalidate(`year:${plan.academicYearId}`);
      return {
        examination: await this.getAccessible(auth, result.exam.id),
        imported: plan.rows.length,
        created: result.created,
        updated: result.updated,
        unchanged: result.unchanged,
        skippedRows: plan.errorCount,
      };
    } finally {
      await this.state.releaseLock(`exam-import:lock:${token}`, lock);
    }
  }

  async update(
    auth: AuthContext,
    id: string,
    patch: { name?: string; maxMarks?: number; examDate?: string | null },
  ): Promise<ExaminationView> {
    const current = await this.getAccessible(auth, id);
    await this.dataSource.transaction(async (m) => {
      const exam = await m.createQueryBuilder(Examination, 'x').setLock('pessimistic_write').where('x.id = :id', { id }).getOneOrFail();
      const [{ top, finalized }] = (await m.query(
        `SELECT max(marks) AS top, count(*) FILTER (WHERE status = 'finalized') AS finalized FROM exam_marks WHERE examination_id = $1`,
        [id],
      )) as Array<{ top: string | null; finalized: string }>;

      if (patch.maxMarks !== undefined && patch.maxMarks !== exam.maxMarks) {
        if (Number(finalized) > 0) {
          throw Errors.conflict('The maximum cannot be changed after marks have been finalized.', undefined, 'EXAM_HAS_FINALIZED_MARKS');
        }
        if (top !== null && Number(top) > patch.maxMarks) {
          throw new AppError(422, 'MAX_BELOW_EXISTING_MARKS', `A student already has ${Number(top)} marks, which is above the new maximum.`, { highestMark: Number(top) });
        }
      }
      if (patch.name !== undefined && patch.name.toLowerCase() !== exam.name.toLowerCase()) {
        const [clash] = (await m.query(
          `SELECT 1 FROM examinations WHERE academic_year_id = $1 AND section_id = $2 AND term = $3 AND lower(name) = lower($4) AND id <> $5`,
          [exam.academicYearId, exam.sectionId, exam.term, patch.name, id],
        )) as unknown[];
        if (clash) throw Errors.duplicate(`"${patch.name}" already exists for this term and section.`);
      }
      const before = { name: exam.name, maxMarks: exam.maxMarks, examDate: exam.examDate };
      const next = {
        name: patch.name ?? exam.name,
        maxMarks: patch.maxMarks ?? exam.maxMarks,
        examDate: patch.examDate === undefined ? exam.examDate : patch.examDate,
      };
      if (before.name === next.name && before.maxMarks === next.maxMarks && before.examDate === next.examDate) return;
      await m.update(Examination, { id }, next);
      await this.audit.log(m, {
        actor: auth,
        action: 'examination.update',
        entityType: 'examination',
        entityId: id,
        academicYearId: exam.academicYearId,
        sectionId: exam.sectionId,
        before,
        after: next,
        context: { sectionLabel: current.sectionLabel, examName: next.name, term: exam.term },
      });
    });
    await this.state.invalidate(`year:${current.academicYearId}`);
    return this.getAccessible(auth, id);
  }

  /** Only an examination that has no marks at all can be removed; anything with results is history. */
  async remove(auth: AuthContext, id: string): Promise<void> {
    const current = await this.getAccessible(auth, id);
    await this.dataSource.transaction(async (m) => {
      await m.createQueryBuilder(Examination, 'x').setLock('pessimistic_write').where('x.id = :id', { id }).getOneOrFail();
      if (await m.existsBy(ExamMark, { examinationId: id })) {
        throw Errors.conflict('This examination already has marks, so it is kept as part of the academic record.', undefined, 'EXAM_HAS_MARKS');
      }
      await m.delete(Examination, { id });
      await this.audit.log(m, {
        actor: auth,
        action: 'examination.delete',
        entityType: 'examination',
        entityId: id,
        academicYearId: current.academicYearId,
        sectionId: current.sectionId,
        before: { name: current.name, term: current.term, maxMarks: current.maxMarks },
        context: { sectionLabel: current.sectionLabel, examName: current.name, term: current.term },
      });
    });
    await this.state.invalidate(`year:${current.academicYearId}`);
  }

  /** The marks-entry sheet: every student of the section with their mark (or null when missing). */
  async sheet(auth: AuthContext, id: string, q: { state?: ResultState; search?: string }) {
    const exam = await this.getAccessible(auth, id);
    const [year] = (await this.dataSource.query(`SELECT id, label, status FROM academic_years WHERE id = $1`, [exam.academicYearId])) as Array<{
      id: string;
      label: string;
      status: 'planned' | 'active' | 'closed';
    }>;
    const rows: Array<{
      enrollment_id: string;
      student_id: string;
      full_name: string;
      mark_id: string | null;
      marks: string | null;
      status: 'entered' | 'finalized' | null;
      version: number | null;
      updated_at: Date | null;
    }> = await this.dataSource.query(
      `SELECT e.id AS enrollment_id, s.student_id, s.full_name, m.id AS mark_id, m.marks, m.status, m.version, m.updated_at
         FROM enrollments e
         JOIN students s ON s.id = e.student_id
         LEFT JOIN exam_marks m ON m.enrollment_id = e.id AND m.examination_id = $3
        WHERE e.academic_year_id = $1 AND e.section_id = $2
        ORDER BY s.full_name, s.student_id`,
      [exam.academicYearId, exam.sectionId, id],
    );
    const all = rows.map((r) => {
      const marks = r.marks === null ? null : Number(r.marks);
      const state: ResultState = marks === null ? 'missing' : (r.status ?? 'entered');
      return {
        enrollmentId: r.enrollment_id,
        studentId: r.student_id,
        fullName: r.full_name,
        marks,
        percent: marks === null ? null : percentOf(marks, exam.maxMarks),
        state,
        version: r.version ?? 0,
        recordId: r.mark_id,
        updatedAt: r.updated_at ? r.updated_at.toISOString() : null,
      };
    });
    const entered = all.filter((r) => r.marks !== null);
    const needle = q.search?.toLowerCase();
    return {
      examination: exam,
      academicYear: year,
      locked: year!.status === 'closed',
      summary: {
        students: all.length,
        missing: all.length - entered.length,
        entered: all.filter((r) => r.state === 'entered').length,
        finalized: all.filter((r) => r.state === 'finalized').length,
        ...summarize(entered.map((r) => r.marks as number)),
        averagePercent: entered.length ? summarize(entered.map((r) => r.percent as number)).average : null,
      },
      rows: all.filter(
        (r) => (!q.state || r.state === q.state) && (!needle || r.fullName.toLowerCase().includes(needle) || r.studentId.toLowerCase().includes(needle)),
      ),
    };
  }

  async history(auth: AuthContext, examId: string, enrollmentId: string) {
    const exam = await this.getAccessible(auth, examId);
    await this.students.assertAccess(auth, enrollmentId);
    const [mark] = (await this.dataSource.query(`SELECT id FROM exam_marks WHERE examination_id = $1 AND enrollment_id = $2`, [exam.id, enrollmentId])) as Array<{ id: string }>;
    return mark ? this.audit.history('exam_mark', mark.id) : [];
  }
}
