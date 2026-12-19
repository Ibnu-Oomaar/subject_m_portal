import ExcelJS from 'exceljs';
import { Readable } from 'node:stream';
import { Errors } from '../common/errors';
import { detectFormat, cellText, MAX_IMPORT_BYTES, MAX_IMPORT_ROWS } from '../excel/import-parser';

export interface ExamImportRawRow {
  rowNumber: number;
  studentId: string;
  marks: string;
  fullName: string;
}

export interface ParsedExamFile {
  rows: ExamImportRawRow[];
  recognised: Partial<Record<'studentId' | 'fullName' | 'marks', string>>;
  ignoredHeaders: string[];
}

const normalizeHeader = (value: string) => value.toLowerCase().replace(/[^a-z0-9]/g, '');

export async function parseExamFile(fileName: string, buffer: Buffer): Promise<ParsedExamFile> {
  const format = detectFormat(fileName, buffer);
  const wb = new ExcelJS.Workbook();
  let ws: ExcelJS.Worksheet | undefined;
  try {
    if (format === 'xlsx') {
      await wb.xlsx.load(buffer as unknown as ExcelJS.Buffer);
      ws = wb.worksheets.find((sheet) => sheet.rowCount > 0);
    } else {
      ws = await wb.csv.read(Readable.from(buffer), { map: (value: unknown) => value, parserOptions: { delimiter: ',' } } as never);
    }
  } catch {
    throw Errors.badRequest('The file could not be read. Check that it is a valid Excel or CSV file.', undefined, 'INVALID_FILE');
  }
  if (!ws || ws.rowCount === 0) throw Errors.badRequest('The file is empty.', undefined, 'EMPTY_FILE');

  const aliases: Record<'studentId' | 'fullName' | 'marks', string[]> = {
    studentId: ['studentid', 'id', 'studentnumber', 'studentno', 'admissionnumber', 'admissionno'],
    fullName: ['studentname', 'fullname', 'name', 'student', 'pupilname'],
    marks: ['marks', 'mark', 'score', 'result', 'obtainedmarks', 'scoreobtained'],
  };
  const lookup = new Map<string, 'studentId' | 'fullName' | 'marks'>();
  for (const [field, values] of Object.entries(aliases) as Array<['studentId' | 'fullName' | 'marks', string[]]>) {
    for (const alias of values) lookup.set(alias, field);
  }

  let headerRow = 0;
  const columns = new Map<number, 'studentId' | 'fullName' | 'marks'>();
  for (let rowNumber = 1; rowNumber <= Math.min(ws.rowCount, 10); rowNumber++) {
    const found = new Map<number, 'studentId' | 'fullName' | 'marks'>();
    ws.getRow(rowNumber).eachCell({ includeEmpty: false }, (cell, column) => {
      const field = lookup.get(normalizeHeader(cellText(cell.value)));
      if (field && ![...found.values()].includes(field)) found.set(column, field);
    });
    if (found.has([...found.keys()].find((column) => found.get(column) === 'studentId') ?? -1) && found.size >= 2) {
      headerRow = rowNumber;
      for (const [column, field] of found) columns.set(column, field);
      break;
    }
  }
  const have = new Set(columns.values());
  if (!headerRow || !have.has('studentId') || !have.has('marks')) {
    throw Errors.badRequest(
      'The file is missing required columns: Student ID and Marks.',
      { missing: [...(!have.has('studentId') ? ['Student ID'] : []), ...(!have.has('marks') ? ['Marks'] : [])] },
      'MISSING_COLUMNS',
    );
  }

  const recognised: ParsedExamFile['recognised'] = {};
  const ignoredHeaders: string[] = [];
  ws.getRow(headerRow).eachCell((cell, column) => {
    const field = columns.get(column);
    const text = cellText(cell.value);
    if (field) recognised[field] = text;
    else if (text) ignoredHeaders.push(text);
  });

  const rows: ExamImportRawRow[] = [];
  for (let rowNumber = headerRow + 1; rowNumber <= ws.rowCount; rowNumber++) {
    const values: Partial<Record<'studentId' | 'fullName' | 'marks', string>> = {};
    for (const [column, field] of columns) values[field] = cellText(ws.getRow(rowNumber).getCell(column).value);
    if (!values.studentId && !values.marks && !values.fullName) continue;
    rows.push({
      rowNumber,
      studentId: values.studentId ?? '',
      marks: values.marks ?? '',
      fullName: values.fullName ?? '',
    });
    if (rows.length > MAX_IMPORT_ROWS) {
      throw Errors.badRequest(`The file has more than ${MAX_IMPORT_ROWS} rows. Split it into smaller files.`, undefined, 'TOO_MANY_ROWS');
    }
  }
  if (!rows.length) throw Errors.badRequest('The file has a header row but no result rows.', undefined, 'EMPTY_FILE');
  return { rows, recognised, ignoredHeaders };
}
