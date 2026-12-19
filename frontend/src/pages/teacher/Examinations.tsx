import { useMutation, useQuery } from '@tanstack/react-query';
import { Download, FileText, Plus, Upload } from 'lucide-react';
import { useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { toast } from 'sonner';
import { EmptyState, ErrorState, PageHeader, StateBadge, TableSkeleton } from '@/components/common';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Progress } from '@/components/ui/progress';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { useWorkspace } from '@/hooks/useWorkspace';
import { ApiError, api, errorMessage } from '@/lib/api';
import { fmtDate, fmtMarks, TERM_LABELS, TERMS } from '@/lib/format';
import { invalidateResults } from '@/lib/queryClient';
import type { Examination, ExamImportPreview, Term } from '@/lib/types';
import { ExamFormDialog } from './ExamFormDialog';

export default function Examinations() {
  const { yearId, sectionId, year, section, sections } = useWorkspace();
  const navigate = useNavigate();
  const [term, setTerm] = useState<'all' | Term>('all');
  const [creating, setCreating] = useState(false);
  const uploadRef = useRef<HTMLInputElement>(null);
  const [importOpen, setImportOpen] = useState(false);
  const [importFile, setImportFile] = useState<File | null>(null);
  const [importName, setImportName] = useState('');
  const [importMax, setImportMax] = useState('');
  const [importDate, setImportDate] = useState('');
  const [importPreview, setImportPreview] = useState<ExamImportPreview | null>(null);
  const [skipInvalid, setSkipInvalid] = useState(false);
  const list = useQuery({
    queryKey: ['examinations', 'list', yearId, sectionId, term],
    queryFn: () => api.get<Examination[]>('/examinations', { academicYearId: yearId, sectionId, term: term === 'all' ? undefined : term }),
    enabled: !!yearId && !!sectionId,
  });
  const previewImport = useMutation({
    mutationFn: () => {
      if (!importFile) throw new Error('Choose an examination file.');
      if (!yearId || !sectionId) throw new Error('Select an academic year and class first.');
      const form = new FormData();
      form.append('academicYearId', yearId);
      form.append('sectionId', sectionId);
      form.append('term', String(term === 'all' ? 1 : term));
      form.append('name', importName.trim());
      form.append('maxMarks', importMax);
      if (importDate) form.append('examDate', importDate);
      form.append('file', importFile);
      return api.upload<ExamImportPreview>('/examinations/import/preview', form);
    },
    onSuccess: (preview) => {
      setImportPreview(preview);
      setSkipInvalid(false);
    },
    onError: (e) => toast.error('Could not read the examination file', { description: errorMessage(e) }),
  });
  const commitImport = useMutation({
    mutationFn: () => api.post<{ examination: Examination; imported: number; created: number; updated: number; unchanged: number; skippedRows: number }>('/examinations/import/commit', {
      token: importPreview!.token,
      skipInvalid,
    }),
    onSuccess: (result) => {
      const parts = [
        result.created ? `${result.created} added` : '',
        result.updated ? `${result.updated} updated` : '',
        result.unchanged ? `${result.unchanged} unchanged` : '',
        result.skippedRows ? `${result.skippedRows} skipped` : '',
      ].filter(Boolean);
      toast.success(parts.length ? `Results saved: ${parts.join(', ')}.` : 'No results needed updating.');
      setImportOpen(false);
      setImportFile(null);
      setImportPreview(null);
      void invalidateResults();
      void list.refetch();
    },
    onError: (e) => {
      if (e instanceof ApiError && ['IMPORT_EXPIRED', 'IMPORT_STALE'].includes(e.code)) {
        setImportPreview(null);
        setSkipInvalid(false);
      }
      toast.error('Could not complete the import', { description: errorMessage(e) });
    },
  });
  const closed = year?.status === 'closed';

  if (!yearId || !sectionId) return <EmptyState icon={FileText} title="Create an academic year first" description="Examinations belong to an academic year." action={<Button asChild><Link to="/academic-years">Academic years</Link></Button>} />;

  return (
    <div>
      <PageHeader
        title="Examinations"
        description={`Class ${section?.label} · ${year?.label}${closed ? ' (closed, read only history)' : ''}. Create each examination with its own maximum marks, enter results, and review past examinations.`}
        actions={
          <>
            <input
              ref={uploadRef}
              type="file"
              accept=".xlsx,.csv"
              className="sr-only"
              aria-label="Upload examination"
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (file) {
                  setImportFile(file);
                  setImportName('');
                  setImportMax('');
                  setImportDate('');
                  setImportPreview(null);
                  setSkipInvalid(false);
                  setImportOpen(true);
                }
                e.target.value = '';
              }}
            />
            <Button variant="outline" size="sm" onClick={() => uploadRef.current?.click()} disabled={closed} title={closed ? 'This academic year is closed' : undefined}>
              <Upload /> Upload exam
            </Button>
            {term !== 'all' && (
              <Button variant="outline" size="sm" onClick={() => void api.download('/exports/exam-marks', { academicYearId: yearId, sectionId, term }).then((n) => toast.success(`Downloaded ${n}`)).catch((e) => toast.error(errorMessage(e)))}>
                <Download /> Export {TERM_LABELS[term]}
              </Button>
            )}
            <Button size="sm" onClick={() => setCreating(true)} disabled={closed} title={closed ? 'This academic year is closed' : undefined}>
              <Plus /> New examination
            </Button>
          </>
        }
      />

      <div className="mb-3 flex items-center gap-2">
        <span className="text-xs text-muted-foreground">Term</span>
        <Select value={String(term)} onValueChange={(v) => setTerm(v === 'all' ? 'all' : (Number(v) as Term))}>
          <SelectTrigger size="sm" aria-label="Filter by term" className="w-36">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">All terms</SelectItem>
            {TERMS.map((t) => <SelectItem key={t} value={String(t)}>{TERM_LABELS[t]}</SelectItem>)}
          </SelectContent>
        </Select>
      </div>

      <Card className="overflow-hidden p-0">
        {list.isPending ? (
          <TableSkeleton cols={6} />
        ) : list.isError ? (
          <div className="p-4"><ErrorState error={list.error} onRetry={() => void list.refetch()} /></div>
        ) : list.data.length === 0 ? (
          <div className="p-4">
            <EmptyState icon={FileText} title="No examinations yet" description={term === 'all' ? `No examinations have been created for Class ${section?.label} in ${year?.label}.` : `No ${TERM_LABELS[term]} examinations for Class ${section?.label}.`} action={!closed && <Button onClick={() => setCreating(true)}><Plus /> New examination</Button>} />
          </div>
        ) : (
          <Table>
            <TableHeader>
              <TableRow className="hover:bg-transparent">
                <TableHead>Examination</TableHead>
                <TableHead>Term</TableHead>
                <TableHead>Date</TableHead>
                <TableHead className="text-right">Maximum</TableHead>
                <TableHead className="min-w-40">Marks entered</TableHead>
                <TableHead>Status</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {list.data.map((x) => (
                <TableRow key={x.id} className="cursor-pointer" onClick={() => navigate(`/examinations/${x.id}`)}>
                  <TableCell className="font-medium">
                    <Link to={`/examinations/${x.id}`} className="hover:underline" onClick={(e) => e.stopPropagation()}>{x.name}</Link>
                  </TableCell>
                  <TableCell>{x.termLabel}</TableCell>
                  <TableCell className="text-muted-foreground">{fmtDate(x.examDate)}</TableCell>
                  <TableCell className="tabular text-right">{fmtMarks(x.maxMarks)}</TableCell>
                  <TableCell>
                    <div className="flex items-center gap-2">
                      <Progress value={x.enrolled ? (x.entered / x.enrolled) * 100 : 0} className="w-24" aria-label="Marks entered" />
                      <span className="tabular text-xs text-muted-foreground">{x.entered}/{x.enrolled}</span>
                    </div>
                  </TableCell>
                  <TableCell><StateBadge state={x.state} /></TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </Card>

      <Dialog open={importOpen} onOpenChange={(open) => !previewImport.isPending && !commitImport.isPending && setImportOpen(open)}>
        <DialogContent className="max-w-2xl">
          <DialogHeader>
            <DialogTitle>Upload examination results</DialogTitle>
            <DialogDescription>
              Upload a CSV or Excel file with Student ID and Marks columns. Re-uploading this examination updates entered marks and fills in missing results. Blank marks stay missing.
            </DialogDescription>
          </DialogHeader>

          <div className="grid gap-3 sm:grid-cols-2">
            <div>
              <Label htmlFor="import-exam-name" className="mb-1.5">Examination name</Label>
              <Input id="import-exam-name" value={importName} onChange={(e) => setImportName(e.target.value)} placeholder="For example: Term 2 Mathematics" />
            </div>
            <div>
              <Label htmlFor="import-exam-max" className="mb-1.5">Maximum marks</Label>
              <Input id="import-exam-max" type="number" min="0" step="any" value={importMax} onChange={(e) => setImportMax(e.target.value)} placeholder="e.g. 40" />
            </div>
            <div>
              <Label htmlFor="import-exam-term" className="mb-1.5">Term</Label>
              <Input id="import-exam-term" value={TERM_LABELS[term === 'all' ? 1 : term]} disabled />
            </div>
            <div>
              <Label htmlFor="import-exam-date" className="mb-1.5">Date <span className="font-normal text-muted-foreground">(optional)</span></Label>
              <Input id="import-exam-date" type="date" value={importDate} onChange={(e) => setImportDate(e.target.value)} />
            </div>
          </div>

          <div className="rounded-md border px-3 py-2 text-[13px]">
            <span className="font-medium">{importFile?.name}</span>
            <span className="ml-2 text-muted-foreground">Student ID is required; leave Marks blank to keep that student missing</span>
          </div>

          {importPreview && (
            <div className="space-y-3">
              <div className="flex gap-4 text-xs">
                <span>{importPreview.summary.totalRows} rows</span>
                <span className="text-state-finalized">{importPreview.summary.importable} ready</span>
                {importPreview.summary.updates > 0 && <span className="text-state-partial">{importPreview.summary.updates} will update existing marks</span>}
                {importPreview.summary.withErrors > 0 && <span className="text-destructive">{importPreview.summary.withErrors} with errors</span>}
              </div>
              {importPreview.existingExamination && (
                <p className="text-xs text-muted-foreground">This examination already exists. Valid rows can update entered marks or fill marks that are currently missing.</p>
              )}
              {importPreview.summary.withErrors > 0 && (
                <div className="space-y-1.5">
                  <label className="flex items-center gap-2 text-[13px]">
                    <input type="checkbox" checked={skipInvalid} onChange={(e) => setSkipInvalid(e.target.checked)} />
                    Skip rows with errors, including missing marks, and import valid rows only
                  </label>
                  <p className="text-xs text-muted-foreground">
                    Skipped or absent students stay in the examination with a Missing status. Their marks can be entered later from the examination page.
                  </p>
                </div>
              )}
              <div className="max-h-52 overflow-auto rounded-md border">
                <Table>
                  <TableHeader>
                    <TableRow className="hover:bg-transparent">
                      <TableHead>Row</TableHead>
                      <TableHead>Student ID</TableHead>
                      <TableHead>Student</TableHead>
                      <TableHead className="text-right">Marks</TableHead>
                      <TableHead>Action / status</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {importPreview.rows.map((row) => (
                      <TableRow key={row.rowNumber}>
                        <TableCell>{row.rowNumber}</TableCell>
                        <TableCell>{row.studentId}</TableCell>
                        <TableCell>{row.fullName || '—'}</TableCell>
                        <TableCell className="text-right">{row.marks}</TableCell>
                        <TableCell>
                          {row.status === 'ready' ? <span className={row.action === 'update' ? 'text-state-partial' : 'text-state-finalized'}>{row.action === 'update' ? 'Update entered mark' : 'Enter mark'}</span> : (
                            <span className="text-xs text-destructive">{row.issues.map((issue) => issue.message).join(' ')}</span>
                          )}
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            </div>
          )}

          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setImportOpen(false)} disabled={previewImport.isPending || commitImport.isPending}>Cancel</Button>
            {!importPreview ? (
              <Button
                loading={previewImport.isPending}
                disabled={!importName.trim() || !importMax}
                onClick={() => previewImport.mutate()}
              >
                Preview import
              </Button>
            ) : (
              <Button
                loading={commitImport.isPending}
                disabled={importPreview.summary.importable === 0 || (importPreview.summary.withErrors > 0 && !skipInvalid)}
                onClick={() => commitImport.mutate()}
              >
                Import {importPreview.summary.importable} result{importPreview.summary.importable === 1 ? '' : 's'}
              </Button>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <ExamFormDialog open={creating} onOpenChange={setCreating} yearId={yearId} sections={sections} defaultSectionId={sectionId} defaultTerm={term === 'all' ? 1 : term} onSaved={(created) => created.length === 1 && navigate(`/examinations/${created[0]!.id}`)} />
    </div>
  );
}
