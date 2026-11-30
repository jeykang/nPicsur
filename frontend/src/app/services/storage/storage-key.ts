// The server sets the document base to the public installation path.
export function deploymentStorageKey(name: string): string {
  const path = new URL(document.baseURI).pathname.replace(/\/+$/, '');
  return `picsur:${encodeURIComponent(path)}:${name}`;
}
