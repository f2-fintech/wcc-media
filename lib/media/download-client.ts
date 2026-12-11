export function downloadLink(url: string, filename?: string) {
  const link = document.createElement('a');
  link.href = url;
  if (filename) link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
}

export async function fetchMediaLink(mediaId: string, inline = false) {
  const request = async (pin?: string) => {
    const response = await fetch('/api/public/gallery/download', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mediaId, pin, inline }),
    });
    return { response, data: await response.json() };
  };
  let { response, data } = await request();
  if (response.status === 401 && data.pinRequired) {
    const pin = window.prompt('Enter the album PIN');
    if (pin === null) return;
    ({ response, data } = await request(pin));
  }
  if (!response.ok || !data.url) throw new Error(data.error || 'Could not prepare media.');
  return data.url as string;
}
