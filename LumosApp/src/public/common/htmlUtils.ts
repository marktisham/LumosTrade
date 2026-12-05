// Shared HTML escaping, loaded on every page by templates/master.ejs.
// Use it for any value from the database, the user or a model that is put into
// innerHTML or into an attribute written as HTML text (value="...", title="...").

function escapeHtml(value: unknown): string {
  if (value === null || value === undefined) return '';
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}
