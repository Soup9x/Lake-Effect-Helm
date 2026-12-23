import { notFound } from 'next/navigation';
import { isUuid } from '@/lib/ids';
import { withTenant } from '@/lib/db/client';
import { actorOf, getServerIdentity } from '@/lib/auth/server-identity';
import { ClientFrame } from '@/components/shell/client-frame';
import { PageHeader } from '@/components/app-shell';
import { PdfViewer } from '@/components/pdf-viewer';
import { downloadHref, isPdf } from '@/lib/ui/pdf';
import { formatBytes } from '@/lib/ui/documents';

export const dynamic = 'force-dynamic';

/**
 * An uploaded file, opened in Helm: today, PDFs, in the built-in viewer.
 *
 * The page reads only the file's name and where it lives, never its bytes;
 * the viewer fetches those from the ordinary download route, which applies
 * helm.open_document()'s checks and writes the audit row. The WHERE clause
 * repeats that function's visibility rules on top of RLS, so a client user
 * cannot learn even the name of an internal-only file from this URL.
 *
 * Anything that is not a PDF gets a plain download link: links only send PDFs
 * here (lib/ui/pdf.ts), so this is for an old bookmark or a mistyped URL.
 */
export default async function FileViewRoute({ params }: { params: Promise<{ attachmentId: string }> }) {
  const identity = await getServerIdentity();
  const { attachmentId } = await params;
  if (!isUuid(attachmentId)) notFound();

  const file = await withTenant(actorOf(identity), async (tx) => {
    const [row] = await tx<{
      id: string; filename: string; content_type: string; byte_size: string;
      organization_id: string; organization_name: string;
      folder_id: string | null; folder_path: string[] | null;
      node_id: string | null; node_name: string | null;
      page_id: string | null; page_title: string | null;
    }[]>`
      SELECT a.id, a.filename, a.content_type, a.byte_size,
             a.organization_id, o.name AS organization_name,
             a.folder_id, CASE WHEN a.folder_id IS NOT NULL THEN helm.document_folder_path(a.folder_id) END AS folder_path,
             a.node_id, n.name AS node_name,
             a.page_id, p.title AS page_title
      FROM attachment a
      JOIN organization o ON o.id = a.organization_id
      LEFT JOIN asset_node n ON n.id = a.node_id
      LEFT JOIN document_page p ON p.id = a.page_id
      WHERE a.id = ${attachmentId}::uuid
        AND a.deleted_at IS NULL
        AND (a.is_document OR a.node_id IS NOT NULL OR a.page_id IS NOT NULL)
        AND helm.org_in_scope(a.organization_id)
        AND helm.internal_visible(a.is_internal_only)
    `;
    return row ?? null;
  });
  if (!file) notFound();

  const org = file.organization_id;
  const trail = [
    { label: 'Clients', href: '/organizations' },
    { label: file.organization_name, href: `/organizations/${org}` },
    ...(file.node_id
      ? [{ label: file.node_name ?? 'Record', href: `/assets/${file.node_id}` }]
      : file.page_id
        ? [
            { label: 'Documents', href: `/organizations/${org}/documents` },
            { label: file.page_title ?? 'Written document', href: `/documents/${file.page_id}` },
          ]
        : [
            { label: 'Documents', href: `/organizations/${org}/documents` },
            ...(file.folder_id && file.folder_path?.length
              ? [{ label: file.folder_path.join(' / '), href: `/organizations/${org}/documents?folder=${file.folder_id}` }]
              : []),
          ]),
  ];
  const download = downloadHref(file.id);

  return (
    <ClientFrame organizationId={org} active={file.node_id ? undefined : 'documents'}>
      <PageHeader title={file.filename} description={formatBytes(Number(file.byte_size))} trail={trail} />
      {isPdf(file.content_type, file.filename) ? (
        <PdfViewer src={`${download}?for=view`} filename={file.filename} downloadHref={download} />
      ) : (
        <div className="px-6 py-10 text-sm text-ink-muted">
          Helm can only show PDFs here.{' '}
          <a href={download} download={file.filename} className="text-brand underline">Download {file.filename}</a>
        </div>
      )}
    </ClientFrame>
  );
}
