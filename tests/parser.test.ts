import { describe, expect, it } from 'vitest';
import { parseLine } from '../src/protocol/parser';
import { STATUS_FLAGS, decodeStatusFlags } from '../src/protocol/types';

const TELEM =
  '@TELEM id=1 online=1 proto=1 fw=v1.1.1 mode=PID cmd=PID flags=0x000F sg90=45.00 mcp=30.00 pip=60.00 pwma=100 pwmb=-80 txn=42 rssi=-60 per=0.0 age=20';
const CAL =
  '@CAL id=1 axis=A cmd=CAP status=CAL_OK code=0 mask=3 point=1 plane=0 bx=11.000 by=-1.000 bz=4.000 deg=45.00';
const TUNE = '@TUNE id=1 cmd=PID txn=42 result=ACK';

describe('@TELEM', () => {
  it('parses the contract example', () => {
    const p = parseLine(TELEM);
    expect(p.kind).toBe('telem');
    if (p.kind !== 'telem') return;
    expect(p).toMatchObject({
      id: 1, online: true, proto: 1, fw: 'v1.1.1', mode: 'PID', cmd: 'PID', flags: 0x000f,
      sg90: 45, mcp: 30, pip: 60, pwma: 100, pwmb: -80, txn: 42, rssi: -60, per: 0, age: 20,
    });
    expect(p.extras).toEqual({});
  });

  it('accepts keys in any order and tabs as separators', () => {
    const shuffled = TELEM.split(' ').slice(1).reverse().join('\t');
    const p = parseLine('@TELEM\t' + shuffled);
    expect(p.kind).toBe('telem');
    if (p.kind === 'telem') expect(p.mcp).toBe(30);
  });

  it('preserves unknown v1.1.x keys and ignores junk tokens', () => {
    const p = parseLine(TELEM.replace('mode=PID', 'newkey=abc mode=PID') + ' junk =x future=7');
    expect(p.kind).toBe('telem');
    if (p.kind !== 'telem') return;
    expect(p.extras).toEqual({ newkey: 'abc', future: '7' });
    expect(p.mode).toBe('PID');
  });

  it('accepts the latched IDLE + FAILSAFE form and mode "?"', () => {
    const p = parseLine(TELEM.replace('mode=PID', 'mode=IDLE').replace('0x000F', '0x004F'));
    if (p.kind !== 'telem') throw new Error('expected telem');
    expect(p.mode).toBe('IDLE');
    expect(decodeStatusFlags(p.flags).FAILSAFE).toBe(true);
    expect(parseLine(TELEM.replace('mode=PID', 'mode=?')).kind).toBe('telem');
  });

  it.each([
    ['id out of range', TELEM.replace('id=1 ', 'id=6 ')],
    ['id zero', TELEM.replace('id=1 ', 'id=0 ')],
    ['id fractional', TELEM.replace('id=1 ', 'id=1.5 ')],
    ['missing id', TELEM.replace('id=1 ', '')],
    ['bad hex flags', TELEM.replace('0x000F', '0xZZZZ')],
    ['decimal flags', TELEM.replace('0x000F', '15')],
    ['non-finite mcp', TELEM.replace('mcp=30.00', 'mcp=NaN')],
    ['infinite pip', TELEM.replace('pip=60.00', 'pip=1e999')],
    ['bad mode', TELEM.replace('mode=PID', 'mode=WAT')],
    ['pwm out of range', TELEM.replace('pwma=100', 'pwma=1001')],
    ['empty body', '@TELEM'],
  ])('returns malformed for %s', (_n, line) => {
    const p = parseLine(line);
    expect(p.kind).toBe('malformed');
    if (p.kind === 'malformed') {
      expect(p.tag).toBe('@TELEM');
      expect(p.raw).toBe(line);
    }
  });
});

describe('@CAL', () => {
  it('parses the contract example', () => {
    const p = parseLine(CAL);
    if (p.kind !== 'cal') throw new Error('expected cal');
    expect(p).toMatchObject({
      id: 1, axis: 'A', cmd: 'CAP', status: 'CAL_OK', code: 0, mask: 3, point: 1, plane: 0,
      bx: 11, by: -1, bz: 4, deg: 45,
    });
  });

  it('accepts any key order and keeps extras', () => {
    const p = parseLine('@CAL deg=1 bz=1 by=1 bx=1 plane=2 point=3 mask=15 code=6 status=ERR_BAD_STATE cmd=ENTER axis=B id=5 x_new=9');
    if (p.kind !== 'cal') throw new Error('expected cal');
    expect(p.status).toBe('ERR_BAD_STATE');
    expect(p.id).toBe(5);
    expect(p.extras).toEqual({ x_new: '9' });
  });

  it.each([
    ['bad axis', CAL.replace('axis=A', 'axis=C')],
    ['code/status mismatch', CAL.replace('code=0', 'code=3')],
    ['code out of range', CAL.replace('code=0', 'code=8')],
    ['unknown status', CAL.replace('CAL_OK', 'CAL_MAYBE')],
    ['missing deg', CAL.replace(' deg=45.00', '')],
    ['bad id', CAL.replace('id=1', 'id=9')],
  ])('returns malformed for %s', (_n, line) => {
    const p = parseLine(line);
    expect(p.kind).toBe('malformed');
    if (p.kind === 'malformed') expect(p.tag).toBe('@CAL');
  });
});

describe('@TUNE', () => {
  it('parses ACK / REJECTED / TIMEOUT', () => {
    for (const result of ['ACK', 'REJECTED', 'TIMEOUT']) {
      const p = parseLine(`@TUNE id=1 cmd=STOP txn=44 result=${result}`);
      if (p.kind !== 'tune') throw new Error('expected tune');
      expect(p).toMatchObject({ id: 1, cmd: 'STOP', txn: 44, result });
    }
  });

  it('is order independent and preserves extras', () => {
    const p = parseLine('@TUNE future=1 result=ACK txn=3 cmd=SGZERO id=2');
    if (p.kind !== 'tune') throw new Error('expected tune');
    expect(p).toMatchObject({ id: 2, cmd: 'SGZERO', txn: 3 });
    expect(p.extras).toEqual({ future: '1' });
  });

  it.each([
    ['txn zero', TUNE.replace('txn=42', 'txn=0')],
    ['txn too big', TUNE.replace('txn=42', 'txn=256')],
    ['bad result', TUNE.replace('ACK', 'MAYBE')],
    ['bad cmd', TUNE.replace('cmd=PID', 'cmd=WIFI')],
    ['missing result', '@TUNE id=1 cmd=PID txn=42'],
  ])('returns malformed for %s', (_n, line) => {
    const p = parseLine(line);
    expect(p.kind).toBe('malformed');
    if (p.kind === 'malformed') expect(p.tag).toBe('@TUNE');
  });
});

describe('other lines', () => {
  it('parses hub and node boot banners', () => {
    expect(parseLine('[BOOT] robot_hand_3f hub v1.1.1 (proto 1)')).toMatchObject({ kind: 'boot_hub', version: 'v1.1.1', proto: 1 });
    expect(parseLine('[BOOT] robot_hand_3f node v1.1.1 (proto 1)')).toMatchObject({ kind: 'boot_node', version: 'v1.1.1' });
  });

  it('parses ERR / WARN / generic log lines', () => {
    expect(parseLine('ERR: line too long\r')).toMatchObject({ kind: 'err', message: 'line too long' });
    expect(parseLine('WARN: 2 tune result event(s) dropped (event queue full)').kind).toBe('warn');
    expect(parseLine('[HUB] ESP-NOW ready | MAC 02:52:48:00:00:00 | CH 1 | v1.1.1').kind).toBe('log');
    expect(parseLine('').kind).toBe('log');
  });

  it('never throws on garbage', () => {
    for (const s of ['@', '@TELEM ===', '@CAL @CAL', '\u0000\u0001', '@TUNE id=\uD800']) {
      expect(() => parseLine(s)).not.toThrow();
    }
  });
});

describe('status flags', () => {
  it('has the contract bit masks', () => {
    expect(STATUS_FLAGS).toEqual({
      SENS_A_OK: 0x1, SENS_B_OK: 0x2, CAL_A_VALID: 0x4, CAL_B_VALID: 0x8, STALL_A: 0x10,
      STALL_B: 0x20, FAILSAFE: 0x40, CALIB_ACTIVE: 0x80, TUNE_ERR: 0x100,
    });
  });

  it('decodes masks', () => {
    const f = decodeStatusFlags(0x000f);
    expect([f.SENS_A_OK, f.SENS_B_OK, f.CAL_A_VALID, f.CAL_B_VALID]).toEqual([true, true, true, true]);
    expect([f.STALL_A, f.FAILSAFE, f.TUNE_ERR]).toEqual([false, false, false]);
    const g = decodeStatusFlags(0x0140);
    expect([g.FAILSAFE, g.TUNE_ERR, g.CALIB_ACTIVE]).toEqual([true, true, false]);
    expect(decodeStatusFlags(Number.NaN).FAILSAFE).toBe(false);
  });
});


describe('extras fidelity', () => {
  it('preserves mixed-case unknown keys verbatim while known keys stay case-insensitive', () => {
    const p = parseLine('@TUNE ID=1 Cmd=PID TXN=42 Result=ACK NewKey=abc futureKEY=7');
    if (p.kind !== 'tune') throw new Error('expected tune');
    expect(p).toMatchObject({ id: 1, cmd: 'PID', txn: 42, result: 'ACK' });
    expect(p.extras).toEqual({ NewKey: 'abc', futureKEY: '7' });
  });

  it('first occurrence wins case-insensitively for duplicate keys', () => {
    const p = parseLine('@TUNE id=1 cmd=PID txn=42 result=ACK Dup=a dup=b');
    if (p.kind !== 'tune') throw new Error('expected tune');
    expect(p.extras).toEqual({ Dup: 'a' });
  });

  it('stores __proto__ as an own property without touching the prototype', () => {
    const p = parseLine(TUNE + ' __proto__=val polluted=1');
    if (p.kind !== 'tune') throw new Error('expected tune');
    expect(Object.prototype.hasOwnProperty.call(p.extras, '__proto__')).toBe(true);
    expect(Object.getOwnPropertyDescriptor(p.extras, '__proto__')?.value).toBe('val');
    expect(Object.getPrototypeOf(p.extras)).toBe(Object.prototype);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(p.extras.polluted).toBe('1');
  });

  it('keeps extras a plain empty object when there are none', () => {
    const p = parseLine(TELEM);
    if (p.kind !== 'telem') throw new Error('expected telem');
    expect(p.extras).toEqual({});
  });
});

