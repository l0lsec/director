import { describe, expect, it } from 'vitest';
import { plainError, plainReason } from '../../src/renderer/shell/errors';

const coded = (code: string, message: string) => Object.assign(new Error(message), { code });

describe('plain errors', () => {
  it('keeps Claude messages that are already written for people', () => {
    expect(plainReason(coded('CLAUDE_AUTH', 'Your Claude API key was rejected. Check it in Settings.'))).toBe('Your Claude API key was rejected. Check it in Settings.');
    expect(plainReason(coded('NO_MODEL', 'No transcription model installed. Open Settings (Cmd+,) > Transcription to download one.'))).toMatch(/^No transcription model installed/);
  });

  it('never shows tool output, exit codes or JSON', () => {
    const ffmpeg = coded('JOB_FAILED', 'stabilize failed (exit 1): [vidstabdetect @ 0x6000] frame size changed\nError while filtering');
    const r = plainReason(ffmpeg);
    expect(r).not.toMatch(/exit|0x|vidstab|\n/);
    expect(r).toMatch(/try again/i);
    expect(plainReason(coded('CLAUDE_API', 'Claude API error 529: {"type":"error"}'))).toBe('Claude had a problem on its side. Try again in a minute.');
    expect(plainReason(coded('HANDLER_ERROR', "Cannot read properties of undefined (reading 'path')"))).toMatch(/^Something went wrong inside Director/);
    expect(plainReason(coded('BAD_INPUT', 'Invalid payload for video:faces'))).toMatch(/^Something went wrong inside Director/);
  });

  it('names the causes people can act on', () => {
    expect(plainReason('ENOSPC: no space left on device, write')).toMatch(/disk is full/);
    expect(plainReason("EACCES: permission denied, open '/Volumes/x/a.mov'")).toMatch(/Privacy & Security/);
    expect(plainReason('/Users/me/a.mov: Invalid data found when processing input')).toMatch(/plays in QuickTime/);
    expect(plainReason(coded('RANGE', 'playhead must be inside the clip'))).toBe('Move the playhead inside the clip, then try again.');
    expect(plainReason(coded('SIDECAR_MISSING', 'ffmpeg was not found. Install it or set DIRECTOR_FFMPEG.'))).toMatch(/Reinstall Director/);
  });

  it('turns a short plain message into a sentence and leads with what failed', () => {
    expect(plainReason(coded('RANGE', 'roll needs two clips on the same lane'))).toBe('Roll needs two clips on the same lane.');
    expect(plainError(coded('RANGE', 'clip has no audio'), 'Freeze frame')).toBe('Freeze frame did not work. Clip has no audio.');
    expect(plainError(undefined, 'Stabilize')).toMatch(/^Stabilize did not work\. Something went wrong/);
  });
});
