// Reads the key file the user picked in a browser. The desktop app picks its file
// through a native dialog instead (openTextFile in desktop.ts). Either way the file
// is small: anything past the cap is not a key file.

export const KEY_FILE_MAX_BYTES = 64 * 1024;

export function readKeyFileText(file: Blob): Promise<string> {
  if (file.size > KEY_FILE_MAX_BYTES) {
    return Promise.reject(new Error('That file is too large to be a LazyBackup key file.'));
  }
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : '');
    reader.onerror = () => reject(new Error("The file couldn't be read."));
    reader.readAsText(file);
  });
}
