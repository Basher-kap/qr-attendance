import { toDataURL } from 'qrcode';
import { saveFile } from './save-file';
import { buildZip, type ZipEntry } from './zip';

// "Ana Reyes" -> "Ana-Reyes"
export function fileSafe(text: string) {
  return (
    text
      .trim()
      .replace(/[^\p{L}\p{N}]+/gu, '-')
      .replace(/^-+|-+$/g, '') || 'student'
  );
}

function loadImage(src: string) {
  return new Promise<HTMLImageElement>((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('Could not load the QR image'));
    img.src = src;
  });
}

// Makes the print-ready PNG: the QR code with the student's name and class below it.
async function makeQrImage(fullName: string, className: string, token: string) {
  const size = 600;
  const labelHeight = 110;
  const qr = await loadImage(await toDataURL(token, { width: size, margin: 2 }));

  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size + labelHeight;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('This browser cannot create the image');

  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(qr, 0, 0, size, size);

  ctx.textAlign = 'center';
  ctx.fillStyle = '#000000';
  ctx.font = 'bold 36px sans-serif';
  ctx.fillText(fullName, size / 2, size + 45, size - 40);
  ctx.fillStyle = '#555555';
  ctx.font = '26px sans-serif';
  ctx.fillText(className, size / 2, size + 85, size - 40);

  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
  if (!blob) throw new Error('Could not create the image');
  return blob;
}

// Downloads one student's QR code as a PNG.
export async function downloadStudentQr(fullName: string, className: string, token: string) {
  await saveFile(await makeQrImage(fullName, className, token), `${fileSafe(fullName)}-QR.png`);
}

// A name as it is written, only without the characters that Windows, macOS and phones do not allow
// in a file name: "Disomimba, Hussien" stays "Disomimba, Hussien".
export function exactFileName(text: string) {
  return (
    text
      // eslint-disable-next-line no-control-regex
      .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '-')
      .trim()
      .replace(/[. ]+$/, '') || 'student'
  );
}

// Downloads every student's QR code of one class as a single ZIP. The ZIP is named after the class
// ("1st Year.zip") and holds a folder with the same name, with one PNG per student named exactly
// like the student ("Disomimba, Hussien.png"). The images are the same as the single downloads.
export async function downloadClassQrZip(
  className: string,
  students: { fullName: string; qrToken: string }[],
  onProgress: (done: number) => void,
) {
  const folder = exactFileName(className);
  const entries: ZipEntry[] = [];
  const used = new Set<string>();

  for (const [i, student] of students.entries()) {
    const base = exactFileName(student.fullName);
    let name = base;
    for (let n = 2; used.has(name.toLowerCase()); n++) name = `${base} (${n})`; // same name twice
    used.add(name.toLowerCase());

    const image = await makeQrImage(student.fullName, className, student.qrToken);
    entries.push({
      name: `${folder}/${name}.png`,
      data: new Uint8Array(await image.arrayBuffer()),
    });
    onProgress(i + 1);
    await new Promise((resolve) => setTimeout(resolve)); // let the page redraw the progress
  }
  await saveFile(buildZip(entries), `${folder}.zip`);
}
