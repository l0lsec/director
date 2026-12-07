import { invoke } from '../../shell/bridge';

/** A file name made from a project name: letters, digits, spaces and a few safe marks. */
export const exportFileStem = (s: string) => s.replace(/[^\w .()-]+/g, '_').replace(/^\.+/, '').slice(0, 120) || 'Director export';

/** A free path in the export folder for `fileName` ("name (2).mp4" when it is taken). Never outside that folder. */
export async function exportPath(fileName: string): Promise<string> {
  const dir = (await invoke('export:defaultDir', {})).replace(/\/+$/, '');
  if (/[/\\]/.test(fileName) || fileName.includes('..') || fileName.startsWith('.')) throw new Error('File names cannot contain folders.');
  const dot = fileName.lastIndexOf('.');
  const stem = fileName.slice(0, dot), ext = fileName.slice(dot);
  let path = `${dir}/${fileName}`;
  for (let n = 2; await invoke('file:exists', { path }); n++) path = `${dir}/${stem} (${n})${ext}`;
  if (!path.startsWith(`${dir}/`)) throw new Error('Exports stay in the export folder.');
  return path;
}
