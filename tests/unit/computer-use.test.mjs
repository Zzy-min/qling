import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { ComputerUseController } = await import('../../dist/computer-use/controller.js').catch(e => {
  if (e.code === 'ERR_MODULE_NOT_FOUND') return {};
  throw e;
});
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=';
const parsed = result => JSON.parse(result.output);

test('cancel during a coordinate preflight frame stops all further driver calls', async () => {
  await fixture(async ({ controller, driver, calls }) => {
    const abort = new AbortController();
    let frames = 0;
    const original = driver.call;
    driver.call = async (name, args) => {
      if (name !== 'get_window_state') return original(name, args);
      calls.push({ name, args });
      if (++frames === 2) abort.abort();
      return {
        structuredContent: { pid: args.pid, window_id: args.window_id, snapshot_id: 'native', elements: [], screenshot_width: 1, screenshot_height: 1 },
        content: [{ type: 'image', data: png, mimeType: 'image/png' }],
      };
    };
    const capture = parsed(await controller.execute({ action: 'capture', pid: 123, window_id: 42 }));
    const before = calls.length;
    const click = { action: 'click', x: 0, y: 0, snapshot_id: capture.snapshot_id };
    assert.equal(parsed(await controller.execute(click, abort.signal)).code, 'COMPUTER_USE_CANCELED');
    assert.deepEqual(calls.slice(before).map(call => call.name), ['list_windows', 'get_window_state']);
    assert.equal(parsed(await controller.execute(click)).code, 'CAPTURE_REQUIRED');
  });
});

test('verify_value transport loss reports missing evidence and never dispatches input', async () => {
  await fixture(async ({ controller, driver, calls }) => {
    driver.call = async (name, args) => {
      calls.push({ name, args });
      throw new Error('fixture disconnect');
    };
    const result = parsed(await controller.execute({ action: 'verify_value', pid: 123, window_id: 42, label: 'Result', value: '899' }));
    assert.deepEqual(result, { ok: false, action: 'verify_value', verdict: 'unknown', code: 'DRIVER_UNAVAILABLE', next: 'capture' });
    assert.deepEqual(calls.map(call => call.name), ['get_window_state']);
  });
});

test('successful value verification cannot authorize reuse of an input snapshot', async () => {
  await fixture(async ({ controller, driver, calls }) => {
    const target = { pid: 123, window_id: 42 };
    const capture = parsed(await controller.execute({ action: 'capture', ...target }));
    const original = driver.call;
    driver.call = async (name, args) => name === 'get_window_state' ? {
      structuredContent: { ...target, elements_complete: true, elements: [{ label: 'Result', value: '899' }] },
    } : original(name, args);
    const verified = parsed(await controller.execute({ action: 'verify_value', ...target, label: 'Result', value: '899' }));
    assert.deepEqual(verified, { ok: true, action: 'verify_value', verdict: 'satisfied' });
    const reuse = parsed(await controller.execute({ action: 'click', snapshot_id: capture.snapshot_id, element: 1 }));
    assert.equal(reuse.code, 'CAPTURE_REQUIRED');
    assert.equal(calls.some(call => call.name === 'click'), false);
  });
});

test('verify_value is observation-only and requires complete unique exact-window evidence', async () => {
  await fixture(async ({ controller, driver, calls }) => {
    for (const [elements, complete, pid, verdict, role] of [
      [[{ label: 'Result', value: '899' }], true, 123, 'satisfied'],
      [[{ label: 'Result', value: '391' }], true, 123, 'unsatisfied'],
      [[{ label: 'Result', value: '899' }], false, 123, 'unknown'],
      [[{ label: 'Result', value: '899' }, { label: 'Result', value: '899' }], true, 123, 'unknown'],
      [[{ label: 'Result', value: '899' }], true, 999, 'unknown'],
      [[{ label: 'Result', role: 'Text', value: '899' }, { label: 'Result', role: 'Edit', value: '391' }], true, 123, 'satisfied', 'Text'],
      [[{ label: 'Result', role: 'Edit', value: '899' }], true, 123, 'unknown', 'Text'],
    ]) {
      driver.call = async (name, args) => {
        calls.push({ name, args });
        return { structuredContent: { pid, window_id: 42, elements, elements_complete: complete } };
      };
      const result = parsed(await controller.execute({ action: 'verify_value', pid: 123, window_id: 42, label: 'Result', value: '899', ...(role ? { role } : {}) }));
      assert.equal(result.verdict, verdict);
      assert.equal(result.ok, verdict === 'satisfied');
    }
    assert.equal(calls.length, 7);
    assert.ok(calls.every(call => call.name === 'get_window_state'));
  });
});

test('window movement during capture leaves the screenshot observation-only', async () => {
  await fixture(async ({ controller, driver, calls }) => {
    const original = driver.call;
    let x = 0;
    driver.call = async (name, args) => {
      if (name === 'list_windows') return { structuredContent: { windows: [{
        pid: 123, window_id: 42, is_on_screen: true, minimized: false,
        bounds: { x, y: 0, width: 100, height: 100 },
      }] } };
      if (name !== 'get_window_state') return original(name, args);
      x = 80;
      return {
        structuredContent: { pid: 123, window_id: 42, snapshot_id: 'native', elements: [], screenshot_width: 1, screenshot_height: 1 },
        content: [{ type: 'image', data: png, mimeType: 'image/png' }],
      };
    };
    const capture = parsed(await controller.execute({ action: 'capture', pid: 123, window_id: 42 }));
    assert.ok(capture.data.screenshot.path);
    assert.equal(capture.data.coordinate_input_available, false);
    assert.equal(parsed(await controller.execute({ action: 'click', x: 0, y: 0, snapshot_id: capture.snapshot_id })).code, 'WINDOW_GEOMETRY_UNAVAILABLE');
    assert.equal(calls.some(call => call.name === 'click'), false);
  });
});

test('driver-reported unknown outcome overrides an affirmative action acknowledgement', async () => {
  await fixture(async ({ controller, driver, calls }) => {
    const capture = parsed(await controller.execute({ action: 'capture', pid: 123, window_id: 42 }));
    driver.call = async (name, args) => {
      calls.push({ name, args });
      return { structuredContent: { ok: true, verdict: 'unknown_outcome' } };
    };
    const action = { action: 'click', element: 1, snapshot_id: capture.snapshot_id };
    const result = await controller.execute(action);
    assert.equal(result.error?.retriable, false);
    assert.equal(result.meta.computerUse.inputDispatchAttempted, true);
    assert.deepEqual(parsed(result), {
      ok: false, action: 'click', verdict: 'unknown_outcome', code: 'DRIVER_OUTCOME_UNKNOWN', next: 'capture',
    });
    assert.equal(parsed(await controller.execute(action)).code, 'CAPTURE_REQUIRED');
    assert.equal(calls.filter(call => call.name === 'click').length, 1);
  });
});

test('empty action acknowledgement leaves the outcome unknown and consumes the snapshot', async () => {
  await fixture(async ({ controller, driver, calls }) => {
    const capture = parsed(await controller.execute({ action: 'capture', pid: 123, window_id: 42 }));
    driver.call = async (name, args) => {
      calls.push({ name, args });
      return { content: [] };
    };
    const click = { action: 'click', element: 1, snapshot_id: capture.snapshot_id };
    const outcome = parsed(await controller.execute(click));
    assert.equal(outcome.ok, false);
    assert.equal(outcome.verdict, 'unknown_outcome');
    assert.equal(outcome.next, 'capture');
    assert.equal(parsed(await controller.execute(click)).code, 'CAPTURE_REQUIRED');
    assert.equal(calls.filter(call => call.name === 'click').length, 1);
  });
});

test('capture preserves visual evidence but disables pixel input without window geometry', async () => {
  await fixture(async ({ controller, driver, calls }) => {
    driver.call = async (name, args) => {
      calls.push({ name, args });
      return name === 'list_windows' ? { structuredContent: { windows: [] } } : {
        structuredContent: { pid: 123, window_id: 42, snapshot_id: 'native', elements: [], screenshot_width: 1, screenshot_height: 1 },
        content: [{ type: 'image', data: png, mimeType: 'image/png' }],
      };
    };
    const capture = parsed(await controller.execute({ action: 'capture', pid: 123, window_id: 42 }));
    assert.ok(capture.data.screenshot.path);
    assert.equal(capture.data.coordinate_input_available, false);
    assert.equal(parsed(await controller.execute({ action: 'click', x: 0, y: 0, snapshot_id: capture.snapshot_id })).code, 'WINDOW_GEOMETRY_UNAVAILABLE');
    assert.deepEqual(calls.map(call => call.name), ['list_windows', 'get_window_state']);
  });
});

test('coordinate input requires an unchanged preflight frame and uses only its native snapshot', async () => {
  const changedFrame = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
  for (const [preflight, moved, temporarilyMoved] of [[undefined, false], [changedFrame, false], [png, false], [png, true], [png, false, true]]) {
  await fixture(async ({ controller, driver, calls }) => {
    const original = driver.call;
    let captureCount = 0;
    let preflightStarted = false;
    driver.call = async (name, args) => {
      if (name === 'list_windows') return { structuredContent: { windows: [{
        pid: 123, window_id: 42, is_on_screen: true, minimized: false,
        bounds: { x: (temporarilyMoved && captureCount === 1 && preflightStarted) || (moved && captureCount > 1) ? 80 : 0, y: 0, width: 100, height: 100 },
      }] } };
      if (name !== 'get_window_state') return original(name, args);
      const image = ++captureCount === 1 ? png : preflight;
      return {
        structuredContent: { pid: 123, window_id: 42, snapshot_id: `native-${captureCount}`, elements: [], screenshot_width: 1, screenshot_height: 1 },
        content: image ? [{ type: 'image', data: image, mimeType: 'image/png' }] : [],
      };
    };
    const before = parsed(await controller.execute({ action: 'capture', pid: 123, window_id: 42 }));
    const click = { action: 'click', x: 0, y: 0, snapshot_id: before.snapshot_id };
    preflightStarted = true;
    const result = parsed(await controller.execute(click));
    const dispatched = calls.filter(call => call.name === 'click');
    if (preflight === png && !moved && !temporarilyMoved) {
      assert.equal(result.ok, true);
      assert.deepEqual(dispatched.map(call => call.args.snapshot_id), ['native-2']);
    } else {
      assert.equal(result.code, 'STALE_OBSERVATION');
      assert.equal(dispatched.length, 0);
    }
    assert.equal(parsed(await controller.execute(click)).code, 'CAPTURE_REQUIRED');
    if (moved) {
      const fresh = parsed(await controller.execute({ action: 'capture', pid: 123, window_id: 42 }));
      assert.notEqual(fresh.snapshot_id, before.snapshot_id);
      assert.equal(parsed(await controller.execute(click)).code, 'STALE_SNAPSHOT');
      assert.equal(parsed(await controller.execute({ ...click, snapshot_id: fresh.snapshot_id })).ok, true);
      assert.deepEqual(calls.filter(call => call.name === 'click').map(call => call.args.snapshot_id), ['native-4']);
    }
  });
  }
});

test('waiting for the UI to settle invalidates the pre-wait snapshot', async () => {
  await fixture(async ({ controller, calls }) => {
    const target = { action: 'capture', pid: 123, window_id: 42 };
    const before = parsed(await controller.execute(target));
    assert.equal(parsed(await controller.execute({ action: 'wait', duration_ms: 50 })).next, 'capture');
    const click = { action: 'click', element: 1 };
    assert.equal(parsed(await controller.execute({ ...click, snapshot_id: before.snapshot_id })).code, 'CAPTURE_REQUIRED');
    assert.equal(calls.some(call => call.name === 'click'), false);
    const after = parsed(await controller.execute(target));
    assert.equal(parsed(await controller.execute({ ...click, snapshot_id: after.snapshot_id })).ok, true);
  });
});

test('repeated coordinate-only captures retain the screenshot reference', async () => {
  await fixture(async ({ controller, driver }) => {
    const original = driver.call;
    driver.call = async (name, args) => name !== 'get_window_state' ? original(name, args) : ({
      structuredContent: { pid: 123, window_id: 42, snapshot_id: 'native', elements: [], degraded: true, screenshot_width: 1, screenshot_height: 1 },
      content: [{ type: 'image', data: png, mimeType: 'image/png' }],
    });
    const args = { action: 'capture', pid: 123, window_id: 42 };
    const first = parsed(await controller.execute(args));
    const second = parsed(await controller.execute(args));
    assert.equal(second.data.coordinate_input_available, true);
    assert.ok(second.data.screenshot?.path);
    assert.equal(second.data.screenshot.path, first.data.screenshot.path);
    assert.notEqual(second.snapshot_id, first.snapshot_id);
  });
});

test('empty native accessibility capture reports unavailable element input, not a usable tree', async () => {
  await fixture(async ({controller,driver}) => {
    driver.call = async () => ({structuredContent:{snapshot_id:'native',elements:[],degraded:true,degraded_reason:'ax_tree_empty',elements_complete:false}});
    const c=parsed(await controller.execute({action:'capture',pid:123,window_id:42}));
    assert.equal(c.data.input_available,false);
    assert.equal(c.data.element_input_available,false);
    assert.equal(c.data.degraded,true);
    assert.equal(c.data.degraded_reason,'ax_tree_empty');
    assert.equal(c.data.elements_complete,false);
  });
});

test('native screenshot dimensions enable bounded background pixel clicks with a fresh snapshot', async () => {
  await fixture(async ({controller,driver,calls}) => {
    const original=driver.call;
    driver.call=async (name,args) => name==='get_window_state' ? {structuredContent:{pid:args.pid,window_id:args.window_id,snapshot_id:'native',elements:[],degraded:true,screenshot_width:1,screenshot_height:1},content:[{type:'image',data:png,mimeType:'image/png'}]} : original(name,args);
    const c=parsed(await controller.execute({action:'capture',pid:123,window_id:42}));
    assert.equal(c.data.element_input_available,false);
    assert.equal(c.data.coordinate_input_available,true);
    assert.equal(c.data.screenshot_width,1);
    assert.equal(c.data.screenshot_height,1);
    assert.equal(parsed(await controller.execute({action:'click',x:1,y:0,snapshot_id:c.snapshot_id})).code,'ELEMENT_REQUIRED');
    assert.equal(parsed(await controller.execute({action:'click',x:0,y:0,snapshot_id:c.snapshot_id})).ok,true);
    assert.equal(calls.at(-1).args.delivery_mode,'background');
    assert.equal(parsed(await controller.execute({action:'click',x:0,y:0,snapshot_id:c.snapshot_id})).code,'CAPTURE_REQUIRED');
  });
});

test('dimensions without a matching screenshot cannot authorize pixel input', async () => {
  await fixture(async ({controller,driver}) => {
    for (const content of [[],[{type:'image',data:png,mimeType:'image/png'}]]) {
      driver.call=async()=>({structuredContent:{snapshot_id:'native',elements:[],screenshot_width:640,screenshot_height:1064},content});
      const c=parsed(await controller.execute({action:'capture',pid:123,window_id:42}));
      assert.equal(c.data.coordinate_input_available,false);
      assert.equal(c.data.input_available,false);
      assert.equal(parsed(await controller.execute({action:'click',x:10,y:10,snapshot_id:c.snapshot_id})).code,'ELEMENT_REQUIRED');
    }
  });
});

async function fixture(run, options = {}) {
  assert.equal(typeof ComputerUseController, 'function', 'ComputerUseController is not implemented');
  const dir = await mkdtemp(join(tmpdir(), 'qling-computer-'));
  const calls = [];
  let owner = 'session-a:run-a';
  const driver = {
    connect: async () => {},
    call: async (name, args) => {
      calls.push({ name, args });
      if (name === 'list_windows') return { structuredContent: { windows: [{
        pid: 123, window_id: 42, is_on_screen: true, minimized: false,
        bounds: { x: 0, y: 0, width: 100, height: 100 },
      }] } };
      if (name === 'get_window_state') return { structuredContent: { pid: args.pid, window_id: args.window_id, elements: [{ index: 1, role: 'button', label: '确定' }], snapshot_id: 'native-snapshot' }, content: [{ type: 'image', data: png, mimeType: 'image/png' }] };
      return { structuredContent: { ok: true, verdict: 'confirmed' } };
    },
    close: async () => {},
  };
  const controller = new ComputerUseController({ enabled: true, driver, stateDir: dir, identity: () => owner, ...options });
  try { await run({ controller, driver, calls, setOwner: value => { owner = value; } }); }
  finally { await controller.close(); await rm(dir, { recursive: true, force: true }); }
}

test('computer use is disabled without spawning a driver', async () => {
  await fixture(async ({ controller, driver }) => {
    driver.connect = async () => assert.fail('disabled feature started a driver');
    assert.equal(parsed(await controller.execute({ action: 'list_windows' })).code, 'COMPUTER_USE_DISABLED');
  }, { enabled: false });
});

test('numeric string window handles are normalized for the native integer schema', async () => {
  await fixture(async ({ controller, calls }) => {
    await controller.execute({ action: 'capture', pid: 123, window_id: '42' });
    assert.equal(calls.find(call => call.name === 'get_window_state').args.window_id, 42);
  });
});

test('double-click uses the native schema without the single-click-only button field', async () => {
  await fixture(async ({ controller, calls }) => {
    const capture = parsed(await controller.execute({ action: 'capture', pid: 123, window_id: '42' }));
    const result = parsed(await controller.execute({ action: 'double_click', element: 1, snapshot_id: capture.snapshot_id }));
    assert.equal(result.ok, true);
    assert.equal(calls.at(-1).name, 'double_click');
    assert.equal(Object.hasOwn(calls.at(-1).args, 'button'), false);
  });
});

test('extra modifiers cannot bypass hard-blocked key chords', async () => {
  await fixture(async ({ controller }) => {
    const capture = parsed(await controller.execute({ action: 'capture', pid: 123, window_id: '42' }));
    assert.equal(parsed(await controller.execute({ action: 'key', keys: 'shift+alt+f4', snapshot_id: capture.snapshot_id })).code, 'KEY_BLOCKED');
  });
});

test('input requires an exact captured target and a one-use snapshot', async () => {
  await fixture(async ({ controller, calls }) => {
    assert.equal(parsed(await controller.execute({ action: 'click', element: 1 })).code, 'CAPTURE_REQUIRED');
    const capture = parsed(await controller.execute({ action: 'capture', pid: 123, window_id: '42' }));
    assert.equal(capture.ok, true);
    assert.equal(capture.data.elements[0].label, '确定');
    const result = parsed(await controller.execute({ action: 'click', element: 1, snapshot_id: capture.snapshot_id }));
    assert.equal(result.verdict, 'confirmed');
    assert.deepEqual(calls.at(-1), { name: 'click', args: { pid: 123, window_id: 42, element_index: 1, button: 'left', delivery_mode: 'background', snapshot_id: 'native-snapshot' } });
    assert.equal(parsed(await controller.execute({ action: 'click', element: 1, snapshot_id: capture.snapshot_id })).code, 'CAPTURE_REQUIRED');
  });
});

test('wrong snapshot and wrong target never reach the input driver', async () => {
  await fixture(async ({ controller, calls }) => {
    const capture = parsed(await controller.execute({ action: 'capture', pid: 123, window_id: '42' }));
    assert.equal(parsed(await controller.execute({ action: 'click', element: 1, snapshot_id: 'stale' })).code, 'STALE_SNAPSHOT');
    assert.equal(parsed(await controller.execute({ action: 'click', element: 1, snapshot_id: capture.snapshot_id, pid: 999 })).code, 'TARGET_MISMATCH');
    assert.equal(calls.filter(call => call.name === 'click').length, 0);
  });
});

test('session or run switching invalidates the old capture', async () => {
  await fixture(async ({ controller, setOwner }) => {
    const capture = parsed(await controller.execute({ action: 'capture', pid: 123, window_id: '42' }));
    setOwner('session-b:run-a');
    assert.equal(parsed(await controller.execute({ action: 'type', text: 'hello', element: 1, snapshot_id: capture.snapshot_id })).code, 'CAPTURE_REQUIRED');
  });
});

test('transport loss after input is unknown_outcome and is never replayed', async () => {
  await fixture(async ({ controller, driver, calls }) => {
    const capture = parsed(await controller.execute({ action: 'capture', pid: 123, window_id: '42' }));
    driver.call = async (name, args) => { calls.push({ name, args }); throw new Error('private raw failure'); };
    const result = await controller.execute({ action: 'click', element: 1, snapshot_id: capture.snapshot_id });
    assert.equal(parsed(result).verdict, 'unknown_outcome');
    assert.equal(calls.filter(c => c.name === 'click').length, 1);
    assert.doesNotMatch(result.output, /private raw failure/);
  });
});

test('foreground and blocked key aliases are refused before input', async () => {
  await fixture(async ({ controller, calls }) => {
    const capture = parsed(await controller.execute({ action: 'capture', pid: 123, window_id: '42' }));
    assert.equal(parsed(await controller.execute({ action: 'click', element: 1, snapshot_id: capture.snapshot_id, delivery_mode: 'foreground' })).code, 'FOREGROUND_DISABLED');
    for (const keys of ['alt+f4', 'option+f4', 'win+l', 'meta+l', 'cmd+shift+backspace', 'ctrl+alt+delete']) {
      assert.equal(parsed(await controller.execute({ action: 'key', keys, snapshot_id: capture.snapshot_id })).code, 'KEY_BLOCKED');
    }
    assert.equal(calls.filter(call => call.name === 'click').length, 0);
  });
});

test('screenshots stay in local artifacts with bounded duplicate suppression', async () => {
  await fixture(async ({ controller }) => {
    const captures = [];
    for (let n = 0; n < 4; n++) captures.push(parsed(await controller.execute({ action: 'capture', pid: 123, window_id: '42' })));
    assert.deepEqual(captures.map(c => Boolean(c.data.screenshot_omitted)), [false, true, true, false]);
    assert.equal((await readFile(captures[0].data.screenshot.path)).toString('base64'), png);
    assert.ok(captures.every(c => !JSON.stringify(c).includes(png)));
  });
});

test('a rejected new capture cannot leave the previous target active', async () => {
  await fixture(async ({ controller, driver }) => {
    const old = parsed(await controller.execute({ action: 'capture', pid: 123, window_id: '42' }));
    driver.call = async () => ({ isError: true, content: [{ type: 'text', text: 'private error' }] });
    assert.equal(parsed(await controller.execute({ action: 'capture', pid: 234, window_id: '55' })).ok, false);
    assert.equal(parsed(await controller.execute({ action: 'click', element: 1, snapshot_id: old.snapshot_id })).code, 'CAPTURE_REQUIRED');
  });
});

test('closing while input waits for a connection prevents that input from being sent', async () => {
  await fixture(async ({ controller, driver, calls }) => {
    const capture = parsed(await controller.execute({ action: 'capture', pid: 123, window_id: '42' }));
    let release, started;
    const began = new Promise(resolve => { started = resolve; });
    driver.connect = () => new Promise(resolve => { release = resolve; started(); });
    const pending = controller.execute({ action: 'click', element: 1, snapshot_id: capture.snapshot_id });
    await began;
    await controller.close();
    release();
    assert.equal(parsed(await pending).ok, false);
    assert.equal(calls.filter(call => call.name === 'click').length, 0);
  });
});

test('driver reconnection invalidates native snapshot ownership', async () => {
  await fixture(async ({ controller, driver, calls }) => {
    driver.generation = 1;
    const capture = parsed(await controller.execute({ action: 'capture', pid: 123, window_id: '42' }));
    driver.connect = async () => { driver.generation++; };
    assert.equal(parsed(await controller.execute({ action: 'click', element: 1, snapshot_id: capture.snapshot_id })).code, 'CAPTURE_REQUIRED');
    assert.equal(calls.filter(call => call.name === 'click').length, 0);
  });
});

test('capture without a native snapshot cannot authorize element input', async () => {
  await fixture(async ({ controller, driver, calls }) => {
    const original = driver.call;
    driver.call = async (...args) => { const result = await original(...args); delete result.structuredContent.snapshot_id; return result; };
    const capture = parsed(await controller.execute({ action: 'capture', pid: 123, window_id: '42' }));
    assert.equal(capture.ok, true);
    assert.equal(parsed(await controller.execute({ action: 'click', element: 1, snapshot_id: capture.snapshot_id })).code, 'NATIVE_SNAPSHOT_REQUIRED');
    assert.equal(calls.filter(call => call.name === 'click').length, 0);
  });
});

test('a second controller cannot reuse or overwrite another Agent capture', async () => {
  await fixture(async first => {
    const a = parsed(await first.controller.execute({ action: 'capture', pid: 123, window_id: '42' }));
    await fixture(async second => {
      assert.equal(parsed(await second.controller.execute({ action: 'click', element: 1, snapshot_id: a.snapshot_id })).code, 'CAPTURE_REQUIRED');
      await second.controller.execute({ action: 'capture', pid: 234, window_id: '55' });
      assert.equal(parsed(await second.controller.execute({ action: 'click', element: 1, snapshot_id: a.snapshot_id })).code, 'STALE_SNAPSHOT');
      assert.equal(parsed(await first.controller.execute({ action: 'click', element: 1, snapshot_id: a.snapshot_id })).ok, true);
    });
  });
});

test('background unavailable is visible and never escalates focus or retries input', async () => {
  await fixture(async ({ controller, driver, calls }) => {
    const capture = parsed(await controller.execute({ action: 'capture', pid: 123, window_id: '42' }));
    driver.call = async (name, args) => { calls.push({ name, args }); return { isError: true, structuredContent: { code: 'background_unavailable' } }; };
    const result = parsed(await controller.execute({ action: 'click', element: 1, snapshot_id: capture.snapshot_id }));
    assert.equal(result.verdict, 'background_unavailable');
    assert.equal(result.ok, false);
    assert.equal(result.next, 'capture');
    assert.equal(calls.filter(call => call.name === 'click').length, 1);
    assert.equal(calls.at(-1).args.delivery_mode, 'background');
  });
});
