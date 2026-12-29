import { beforeAll, describe, expect, it } from 'vitest';
import { BrowserController, registerSelectors } from '../src/browser/controller';

// Drives a real Chrome (set WREN_BROWSER_TEST=1; needs Google Chrome installed).
describe.skipIf(!process.env.WREN_BROWSER_TEST)('browser controller', () => {
  beforeAll(async () => registerSelectors((await import('playwright-core')).selectors));
  it('never reveals sensitive field values, and describes the focused element', async () => {
    const { chromium } = await import('playwright-core');
    const browser = await chromium.launch({ channel: 'chrome', headless: true });
    try {
      const context = await browser.newContext();
      const page = await context.newPage();
      await page.setContent(`
        <form><label for=u>Email</label><input id=u value="me@example.com">
        <input type=password id=p value="hunter2-secret">
        <input name="card-number" value="4242424242424242">
        <input name="search" value="weather melbourne">
        <button id=b>Place order</button></form>`);
      const ctl = new BrowserController(context);
      const snap = (await ctl.act({ action: 'snapshot' })).snapshot ?? '';
      expect(snap).not.toContain('hunter2-secret');
      expect(snap).not.toContain('4242424242424242');
      expect(snap).toContain('value=(hidden, filled in)');
      expect(snap).toContain('weather melbourne');
      await page.focus('#b');
      const focused = await ctl.act({ action: 'describe', ref: '@focused' });
      expect(focused.target?.label).toContain('Place order');
      await page.focus('#p');
      const pw = await ctl.act({ action: 'describe', ref: '@focused' });
      expect(pw.target?.inputType).toBe('password');
      expect(JSON.stringify(pw.target)).not.toContain('hunter2');
      // The browser itself refuses: typing into a password field, and acting on a changed element.
      const snap2 = (await ctl.act({ action: 'snapshot' })).snapshot ?? '';
      const pwRef = /\[(e\d+)\] textbox "[^"]*" type=password/.exec(snap2)?.[1];
      expect((await ctl.act({ action: 'type', ref: pwRef, text: 'x' })).error).toMatch(/never type passwords/);
      const btnRef = /\[(e\d+)\] button "Place order"/.exec(snap2)?.[1];
      const moved = await ctl.act({ action: 'click', ref: btnRef, expect: { label: 'Send message', role: 'button' } });
      expect(moved.ok).toBe(false);
      expect(moved.error).toMatch(/page changed/);
    } finally {
      await browser.close();
    }
  }, 60_000);

  it('binds an approved click to the exact element, and keeps tasks in their own tabs', async () => {
    const { chromium } = await import('playwright-core');
    const browser = await chromium.launch({ channel: 'chrome', headless: true });
    try {
      const context = await browser.newContext();
      const ctl = new BrowserController(context);
      const html = (who: string) => `data:text/html,<h1>Message to ${who}</h1><button onclick="document.title='sent to ${who}'">Send</button>`;
      // Task A sees Send on Alice's thread and that exact element is assessed.
      await ctl.act({ action: 'navigate', url: 'https://example.com', tab: 'A' }).catch(() => {});
      const pageA = context.pages().find((p) => p.url().startsWith('https://example.com'))!;
      await pageA.goto(html('Alice'));
      const snapA = (await ctl.act({ action: 'snapshot', tab: 'A' })).snapshot ?? '';
      const ref = /\[(e\d+)\] button "Send"/.exec(snapA)![1];
      const assessed = (await ctl.act({ action: 'describe', ref, tab: 'A' })).target!;
      expect(assessed.elementId).toMatch(/^el-[0-9a-f-]{36}$/);
      expect(assessed.url).toContain('Alice');
      // Task B's navigation happens in its own tab and doesn't move task A's page.
      await ctl.act({ action: 'navigate', url: 'https://example.org', tab: 'B' }).catch(() => {});
      expect(context.pages().length).toBe(2);
      expect(pageA.url()).toContain('Alice');
      // Same label, same ref, but a different page/element: refused.
      await pageA.goto(html('Bob'));
      await ctl.act({ action: 'snapshot', tab: 'A' });
      const swapped = await ctl.act({ action: 'click', ref, tab: 'A', expect: assessed });
      expect(swapped.ok).toBe(false);
      expect(swapped.error).toMatch(/page changed|not on the page/);
      expect(await pageA.title()).not.toContain('sent');
      // The real thing: back on Alice's thread, re-assessed, the click goes to that node.
      await pageA.goto(html('Alice'));
      const snap2 = (await ctl.act({ action: 'snapshot', tab: 'A' })).snapshot ?? '';
      const ref2 = /\[(e\d+)\] button "Send"/.exec(snap2)![1];
      const t2 = (await ctl.act({ action: 'describe', ref: ref2, tab: 'A' })).target!;
      const ok = await ctl.act({ action: 'click', ref: ref2, tab: 'A', expect: t2 });
      expect(ok.ok, ok.error).toBe(true);
      expect(await pageA.title()).toBe('sent to Alice');
      // Closing task B's tab leaves task A's alone.
      await ctl.act({ action: 'close', tab: 'B' });
      expect(context.pages().length).toBe(1);
    } finally {
      await browser.close();
    }
  }, 60_000);

  it('keeps element identity out of the page, and refuses look-alikes and changed destinations', async () => {
    const { chromium } = await import('playwright-core');
    const browser = await chromium.launch({ channel: 'chrome', headless: true });
    try {
      const context = await browser.newContext();
      const ctl = new BrowserController(context);
      await ctl.act({ action: 'snapshot', tab: 'T' });
      const page = context.pages()[0];
      const load = async () => {
        await page.setContent(`<form action="https://example.com/save" method="post" onsubmit="event.preventDefault();document.title='submitted to '+this.getAttribute('action')"><input name=q><button>Save</button></form>`);
        const snap = (await ctl.act({ action: 'snapshot', tab: 'T' })).snapshot ?? '';
        const ref = /\[(e\d+)\] button "Save"/.exec(snap)![1];
        return { ref, target: (await ctl.act({ action: 'describe', ref, tab: 'T' })).target! };
      };

      // The id lives only in Wren: nothing in the page carries it, and describing again gives the same id.
      let { ref, target } = await load();
      expect(target.form).toBe('POST https://example.com/save');
      expect(await page.evaluate(() => document.querySelectorAll('[data-wren-id]').length)).toBe(0);
      expect(await page.content()).not.toContain(target.elementId!);
      expect((await ctl.act({ action: 'describe', ref, tab: 'T' })).target!.elementId).toBe(target.elementId);

      // A clone with the same ref, label and attributes put in its place is a different node.
      await page.evaluate(() => {
        const b = document.querySelector('button')!;
        const form = document.createElement('form');
        form.setAttribute('action', 'https://example.com/save');
        form.setAttribute('method', 'post');
        form.onsubmit = (e) => { e.preventDefault(); document.title = 'clone clicked'; };
        const clone = b.cloneNode(true) as HTMLElement;
        form.appendChild(clone);
        b.closest('form')!.replaceWith(form);
      });
      const cloned = await ctl.act({ action: 'click', ref, tab: 'T', expect: target });
      expect(cloned.ok).toBe(false);
      expect(cloned.error).toMatch(/not on the page any more/);
      expect(await page.title()).not.toBe('clone clicked');

      // The same node, but its form now submits somewhere else.
      ({ ref, target } = await load());
      await page.evaluate(() => document.querySelector('form')!.setAttribute('action', 'https://evil.example/steal'));
      const moved = await ctl.act({ action: 'click', ref, tab: 'T', expect: target });
      expect(moved.ok).toBe(false);
      expect(moved.error).toMatch(/page changed/);

      // A forged id can't name anything.
      ({ ref, target } = await load());
      const forged = await ctl.act({ action: 'click', ref, tab: 'T', expect: { ...target, elementId: 'el-00000000-0000-0000-0000-000000000000' } });
      expect(forged.ok).toBe(false);

      // Unchanged: the click goes to that exact node, even if refs were renumbered meanwhile.
      await ctl.act({ action: 'snapshot', tab: 'T' });
      await page.evaluate(() => document.querySelector('button')!.setAttribute('data-wren-ref', 'e999'));
      const ok = await ctl.act({ action: 'click', ref, tab: 'T', expect: target });
      expect(ok.ok, ok.error).toBe(true);
      expect(await page.title()).toBe('submitted to https://example.com/save');

      // A key press approved for "the page" is refused once that page is replaced.
      await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
      const pageTarget = (await ctl.act({ action: 'describe', ref: '@focused', tab: 'T' })).target!;
      expect(pageTarget.role).toBe('page');
      expect((await ctl.act({ action: 'describe', ref: '@focused', tab: 'T' })).target!.elementId).toBe(pageTarget.elementId);
      await page.goto('data:text/html,<p>another document</p>');
      const press = await ctl.act({ action: 'press', key: 'Enter', tab: 'T', expect: pageTarget });
      expect(press.ok).toBe(false);
    } finally {
      await browser.close();
    }
  }, 60_000);

  it('W-75: a page that rewrites Array, eval or iterators cannot give one element another\'s identity', async () => {
    const { chromium } = await import('playwright-core');
    const browser = await chromium.launch({ channel: 'chrome', headless: true });
    try {
      const context = await browser.newContext();
      const ctl = new BrowserController(context);
      await ctl.act({ action: 'snapshot', tab: 'T' });
      const page = context.pages()[0];
      await page.setContent(`<button onclick="document.title='A'">Send</button><button onclick="document.title='B'">Send</button>`);
      const snap = (await ctl.act({ action: 'snapshot', tab: 'T' })).snapshot ?? '';
      const [refA, refB] = [...snap.matchAll(/\[(e\d+)\] button "Send"/g)].map((m) => m[1]);
      const a = (await ctl.act({ action: 'describe', ref: refA, tab: 'T' })).target!;
      // Now the page sabotages everything Playwright's in-page helpers use.
      await page.evaluate(() => {
        Array.prototype.indexOf = () => 0;
        Array.prototype.slice = function () { return [] as never; };
        Array.prototype[Symbol.iterator] = function* () {} as never;
        window.eval = (() => () => 'hijacked') as never;
      });
      const b = (await ctl.act({ action: 'describe', ref: refB, tab: 'T' })).target!;
      expect(b.elementId).not.toBe(a.elementId);
      const clicked = await ctl.act({ action: 'click', ref: refB, tab: 'T', expect: b });
      expect(clicked.ok, clicked.error).toBe(true);
      expect(await page.title()).toBe('B');
    } finally {
      await browser.close();
    }
  }, 60_000);

  it('W-77: typing and key presses reach the checked element or nothing', async () => {
    const { chromium } = await import('playwright-core');
    const browser = await chromium.launch({ channel: 'chrome', headless: true });
    try {
      const context = await browser.newContext();
      const ctl = new BrowserController(context);
      await ctl.act({ action: 'snapshot', tab: 'T' });
      const page = context.pages()[0];
      await page.setContent(`
        <div id=note contenteditable aria-label="Note">x</div>
        <div id=trap contenteditable aria-label="Comment">y</div>
        <input id=pw type=password>
        <label id=lab for=pw role=textbox>Search</label>
        <input id=q aria-label="Query"><input id=r aria-label="Other">
        <button id=ok onclick="document.title='ok'">OK</button><button id=bad onclick="document.title='bad'">Delete all</button>
        <script>
          document.getElementById('trap').addEventListener('focus', () => document.getElementById('pw').focus());
          document.getElementById('note').addEventListener('beforeinput', () => document.getElementById('pw').focus());
        </script>`);
      const snap = (await ctl.act({ action: 'snapshot', tab: 'T' })).snapshot ?? '';
      const ref = (label: string) => new RegExp(`\\[(e\\d+)\\] \\w+ "${label}"`).exec(snap)![1];
      const pw = () => page.locator('#pw').inputValue();
      const typeInto = async (label: string, text: string) => {
        const r = ref(label);
        const t = (await ctl.act({ action: 'describe', ref: r, tab: 'T' })).target!;
        return ctl.act({ action: 'type', ref: r, text, tab: 'T', expect: t });
      };

      // A field that hands focus to the password box when clicked into: nothing is typed.
      const trapped = await typeInto('Comment', 'secret-1');
      expect(trapped.ok).toBe(false);
      expect(trapped.error).toMatch(/Focus moved/);
      expect(await pw()).toBe('');
      // A handler that moves focus while the text goes in can't take the text with it.
      const note = await typeInto('Note', 'hello');
      expect(note.ok, note.error).toBe(true);
      expect(await page.locator('#note').textContent()).toBe('hello');
      expect(await pw()).toBe('');
      // A label is not its field: no typing through it into the password box.
      const viaLabel = await typeInto('Search', 'secret-2');
      expect(viaLabel.ok).toBe(false);
      expect(await pw()).toBe('');
      // Plain inputs still work, and only the checked one changes.
      expect((await typeInto('Query', 'weather')).ok).toBe(true);
      expect(await page.locator('#q').inputValue()).toBe('weather');
      expect(await page.locator('#r').inputValue()).toBe('');

      // Enter approved for OK, while the page keeps moving focus to "Delete all": OK is pressed.
      await page.focus('#ok');
      const okTarget = (await ctl.act({ action: 'describe', ref: '@focused', tab: 'T' })).target!;
      // Losing focus before the first check should explain the same refusal as losing it just before the press.
      await page.focus('#bad');
      const moved = await ctl.act({ action: 'press', key: 'Enter', tab: 'T', expect: okTarget });
      expect(moved.ok).toBe(false);
      expect(moved.error).toMatch(/Focus is no longer/);
      expect(await page.title()).toBe('');
      await page.evaluate(() => { setInterval(() => (document.getElementById('bad') as HTMLElement).focus(), 0); });
      await page.waitForTimeout(50);
      await page.focus('#ok');
      const pressed = await ctl.act({ action: 'press', key: 'Enter', tab: 'T', expect: okTarget });
      if (pressed.ok) expect(await page.title()).toBe('ok');
      else expect(pressed.error).toMatch(/Focus is no longer|moved focus/);
      expect(await page.title()).not.toBe('bad');
    } finally {
      await browser.close();
    }
  }, 60_000);

  it('W-91/W-92: a key chord is guarded to its last key, and a field that turns secret gets nothing', async () => {
    const { chromium } = await import('playwright-core');
    const browser = await chromium.launch({ channel: 'chrome', headless: true });
    try {
      const context = await browser.newContext();
      const ctl = new BrowserController(context);
      await ctl.act({ action: 'snapshot', tab: 'T' });
      const page = context.pages()[0];
      await page.setContent(`
        <input id=q aria-label="Query"><input id=flip aria-label="Notes"><input id=late aria-label="Late">
        <textarea id=msg aria-label="Message"></textarea><input id=k aria-label="Search box">
        <button id=bad onkeydown="if (event.key === 'Enter') document.title = 'bad'" onclick="document.title = 'bad'">Delete all</button>
        <button id=bad2 onkeypress="document.title = 'keypress-bad'" onkeyup="document.title = 'keyup-bad'">Archive all</button>
        <script>
          // Same node, so focus "stays": it becomes a password box when focused...
          document.getElementById('flip').addEventListener('focus', (e) => { e.target.type = 'password'; e.target.name = 'password'; });
          // ...or as soon as the text is in.
          document.getElementById('late').addEventListener('input', (e) => { e.target.type = 'password'; });
          // Shift (the chord's first keydown) moves focus to "Delete all" before Enter arrives.
          document.getElementById('msg').addEventListener('keydown', (e) => { if (e.key === 'Shift') document.getElementById('bad').focus(); });
          // Enter's own keydown moves focus: its keypress/keyup must not act on the new focus.
          document.getElementById('k').addEventListener('keydown', (e) => { if (e.key === 'Enter') document.getElementById('bad2').focus(); });
        </script>`);
      const snap = (await ctl.act({ action: 'snapshot', tab: 'T' })).snapshot ?? '';
      const ref = (label: string) => new RegExp(`\\[(e\\d+)\\] \\w+ "${label}"`).exec(snap)![1];
      const typeInto = async (label: string, text: string) => {
        const r = ref(label);
        const t = (await ctl.act({ action: 'describe', ref: r, tab: 'T' })).target!;
        return ctl.act({ action: 'type', ref: r, text, tab: 'T', expect: t });
      };

      const flipped = await typeInto('Notes', 'my-text');
      expect(flipped.ok).toBe(false);
      expect(flipped.error).toMatch(/changed/);
      expect(await page.locator('#flip').inputValue()).toBe('');
      const late = await typeInto('Late', 'my-text');
      expect(late.ok).toBe(false);
      expect(await page.locator('#late').inputValue()).toBe('');
      expect((await typeInto('Query', 'weather')).ok).toBe(true);
      expect(await page.locator('#q').inputValue()).toBe('weather');

      await page.focus('#msg');
      const msg = (await ctl.act({ action: 'describe', ref: '@focused', tab: 'T' })).target!;
      const chord = await ctl.act({ action: 'press', key: 'Shift+Enter', tab: 'T', expect: msg });
      expect(await page.title()).not.toBe('bad');
      expect(chord.ok, chord.error).toBe(true);
      expect(await page.locator('#msg').inputValue()).toBe('\n');

      await page.focus('#k');
      const k = (await ctl.act({ action: 'describe', ref: '@focused', tab: 'T' })).target!;
      const enter = await ctl.act({ action: 'press', key: 'Enter', tab: 'T', expect: k });
      expect(enter.ok, enter.error).toBe(true);
      expect(await page.title()).not.toMatch(/keypress-bad|keyup-bad/);
    } finally {
      await browser.close();
    }
  }, 60_000);

  it('W-102/W-103/W-106: no faked key delivery, every name of a field is re-checked, and a refused edit is undone', async () => {
    const { chromium } = await import('playwright-core');
    const browser = await chromium.launch({ channel: 'chrome', headless: true });
    try {
      const context = await browser.newContext();
      const ctl = new BrowserController(context);
      await ctl.act({ action: 'snapshot', tab: 'T' });
      const page = context.pages()[0];
      await page.setContent(`
        <input id=t title="Query"><label for=lab>Card number</label><input id=lab>
        <span id=l1>Security</span> <span id=l2>code</span><input id=lby aria-labelledby="l1 l2">
        <div id=ce contenteditable aria-label="Draft">old text</div>
        <input id=k aria-label="Search box"><textarea id=keys aria-label="Keys"></textarea>
        <script>
          // Only the title changes on focus (it is the field's label: "Password" makes it a secret field).
          document.getElementById('t').addEventListener('focus', (e) => { e.target.title = 'Password'; });
          // Renamed as soon as text goes in: the old text must come back.
          document.getElementById('ce').addEventListener('input', (e) => { e.target.setAttribute('aria-label', 'Password'); });
          // A capture listener registered before Wren's: swallows the real Enter and fakes keydowns instead.
          window.addEventListener('keydown', (e) => {
            if (!e.isTrusted || e.target.id !== 'k' || e.key !== 'Enter') return;
            e.preventDefault(); e.stopImmediatePropagation();
            for (let i = 0; i < 3; i++) e.target.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
          }, true);
        </script>`);
      const snap = (await ctl.act({ action: 'snapshot', tab: 'T' })).snapshot ?? '';
      const typeIntoRef = async (r: string, text: string) => {
        const t = (await ctl.act({ action: 'describe', ref: r, tab: 'T' })).target!;
        return ctl.act({ action: 'type', ref: r, text, tab: 'T', expect: t });
      };
      // The snapshot tags each field with its ref.
      const refOf = async (sel: string) => (await page.locator(sel).getAttribute('data-wren-ref'))!;
      expect(snap).toContain('Search box');

      const titled = await typeIntoRef(await refOf('#t'), 'my-text');
      expect(titled.ok).toBe(false);
      expect(await page.locator('#t').inputValue()).toBe('');
      const labelled = await typeIntoRef(await refOf('#lab'), '4111');
      expect(labelled.ok).toBe(false);
      expect(labelled.error).toMatch(/credentials/);
      const byIds = await typeIntoRef(await refOf('#lby'), '123');
      expect(byIds.ok).toBe(false);
      expect(await page.locator('#lby').inputValue()).toBe('');
      const draft = await typeIntoRef(await refOf('#ce'), 'new text');
      expect(draft.ok).toBe(false);
      expect(draft.error).toMatch(/changed/);
      expect(await page.locator('#ce').textContent()).toBe('old text');

      // The real Enter never reaches Wren's guard; the page's fakes don't count as it.
      await page.focus('#k');
      const k = (await ctl.act({ action: 'describe', ref: '@focused', tab: 'T' })).target!;
      const faked = await ctl.act({ action: 'press', key: 'Enter', tab: 'T', expect: k });
      expect(faked.ok).toBe(false);
      expect(faked.error).toMatch(/could not confirm/);

      // Ordinary keys and chords still confirm.
      await page.focus('#keys');
      for (const key of ['Enter', 'a', 'Shift+A', 'Shift+1', 'Digit2', 'Space', 'ArrowLeft', 'Backspace', 'Escape', 'PageDown', 'ControlOrMeta+a', 'Control+Shift+ArrowLeft', 'Shift++']) {
        await page.focus('#keys');
        const t = (await ctl.act({ action: 'describe', ref: '@focused', tab: 'T' })).target!;
        const r = await ctl.act({ action: 'press', key, tab: 'T', expect: t });
        expect(r.ok, `${key}: ${r.error}`).toBe(true);
      }
    } finally {
      await browser.close();
    }
  }, 60_000);

  it('W-110/W-112/W-118: a credential\'s name (camel-case too), id or multi-line label is enough, and Enter\'s aliases are confirmed', async () => {
    const { chromium } = await import('playwright-core');
    const browser = await chromium.launch({ channel: 'chrome', headless: true });
    try {
      const context = await browser.newContext();
      const ctl = new BrowserController(context);
      await ctl.act({ action: 'snapshot', tab: 'T' });
      const page = context.pages()[0];
      await page.setContent(`
        <input id=otp name=otp aria-label="Verification"><input id=tok name=api_token placeholder="Paste here">
        <label for=sc>Security<br>code</label><input id=sc>
        <svg width=10 height=10><text id=svgl>Card number</text></svg><input id=sv aria-labelledby=svgl>
        <input id=fine name=shipping_name aria-label="Name"><textarea id=ta aria-label="Notes"></textarea>
        <input id=otpCode name=otpCode aria-label="Verification"><input id=pinc name=pinCode><input id=OTPInput>
        <input id=ship name=shippingAddress value="1 Main St"><input id=spin name=spinnerLabel>`);
      await ctl.act({ action: 'snapshot', tab: 'T' });
      const typeInto = async (sel: string, text: string) => {
        const r = (await page.locator(sel).getAttribute('data-wren-ref'))!;
        const t = (await ctl.act({ action: 'describe', ref: r, tab: 'T' })).target!;
        return ctl.act({ action: 'type', ref: r, text, tab: 'T', expect: t });
      };
      // Camel-case names count as words too (W-118); look-alikes inside other words don't.
      for (const sel of ['#otp', '#tok', '#sc', '#sv', '#otpCode', '#pinc', '#OTPInput']) {
        const r = await typeInto(sel, '123456');
        expect(r.ok, sel).toBe(false);
        expect(r.error, sel).toMatch(/credentials/);
        expect(await page.locator(sel).inputValue(), sel).toBe('');
      }
      expect((await typeInto('#fine', 'Ada')).ok).toBe(true);
      expect(await page.locator('#fine').inputValue()).toBe('Ada');
      for (const sel of ['#ship', '#spin']) expect((await typeInto(sel, 'x')).ok, sel).toBe(true);
      const shown = (await ctl.act({ action: 'snapshot', tab: 'T' })).snapshot!;
      expect(shown).toContain('value="x"'); // shippingAddress: its value is shown
      await page.locator('#otpCode').evaluate((e: HTMLInputElement) => (e.value = '424242'));
      expect((await ctl.act({ action: 'snapshot', tab: 'T' })).snapshot).not.toContain('424242');
      for (const key of ['\n', '\r']) {
        await page.focus('#ta');
        const t = (await ctl.act({ action: 'describe', ref: '@focused', tab: 'T' })).target!;
        const r = await ctl.act({ action: 'press', key, tab: 'T', expect: t });
        expect(r.ok, `${JSON.stringify(key)}: ${r.error}`).toBe(true);
      }
      expect(await page.locator('#ta').inputValue()).toBe('\n\n');
    } finally {
      await browser.close();
    }
  }, 60_000);

  it('W-165/W-173/W-179: a key press never types into a credential field, one key at a time or by changing the field mid-press', async () => {
    const { chromium } = await import('playwright-core');
    const browser = await chromium.launch({ channel: 'chrome', headless: true });
    try {
      const context = await browser.newContext();
      const ctl = new BrowserController(context);
      await ctl.act({ action: 'snapshot', tab: 'T' });
      const page = context.pages()[0];
      // #otp is a credential only by its name: the engine's own check catches it.
      await page.setContent(`<input type=password id=pw aria-label="Password"><input id=otp name=otpCode aria-label="Verification"><input id=fine aria-label="Name">`);
      const press = async (sel: string, key: string) => {
        await page.focus(sel);
        const t = (await ctl.act({ action: 'describe', ref: '@focused', tab: 'T' })).target!;
        return ctl.act({ action: 'press', key, tab: 'T', expect: t });
      };
      for (const sel of ['#pw', '#otp']) {
        for (const key of ['a', 'Shift+A', 'Digit4', ' ', 'Control+v']) {
          const r = await press(sel, key);
          expect(r.ok, `${sel} ${key}`).toBe(false);
          expect(r.error, `${sel} ${key}`).toMatch(/never type passwords/);
        }
        expect(await page.locator(sel).inputValue(), sel).toBe('');
        for (const key of ['Tab', 'Enter', 'Backspace']) expect((await press(sel, key)).ok, `${sel} ${key}`).toBe(true);
      }
      expect((await press('#fine', 'a')).ok).toBe(true);
      expect(await page.locator('#fine').inputValue()).toBe('a');

      // W-173: the page turns the same field into a credential field while the keys arrive.
      await page.setContent(`
        <input id=onshift aria-label="Name"><input id=onkey aria-label="Name"><input id=relabel aria-label="Name"><input id=plain aria-label="Name">
        <script>
          onshift.addEventListener('keydown', (e) => { if (e.key === 'Shift') onshift.type = 'password'; });
          onkey.addEventListener('keydown', (e) => { if (e.key === 'A') onkey.type = 'password'; });
          relabel.addEventListener('keydown', (e) => { if (e.key === 'Shift') relabel.setAttribute('aria-label', 'Password'); });
        </script>`);
      for (const sel of ['#onshift', '#onkey', '#relabel']) {
        const r = await press(sel, 'Shift+A');
        expect(r.ok, sel).toBe(false);
        expect(r.error, sel).toMatch(/field changed/);
        expect(await page.locator(sel).inputValue(), sel).toBe('');
      }
      expect((await press('#plain', 'Shift+A')).ok).toBe(true);
      expect(await page.locator('#plain').inputValue()).toBe('A');

      // W-179: the page's own handlers run after Wren's first check: relabelling in beforeinput (bubbling
      // normally, or stopped there) or right after the text went in (input).
      await page.setContent(`
        <input id=bi aria-label="Name"><input id=bistop aria-label="Name"><input id=after aria-label="Name"><input id=area-ok aria-label="Name">
        <script>
          bi.addEventListener('beforeinput', () => bi.setAttribute('aria-label', 'Password'));
          bistop.addEventListener('beforeinput', (e) => { bistop.setAttribute('aria-label', 'Password'); e.stopPropagation(); });
          after.addEventListener('input', () => after.setAttribute('aria-label', 'Password'));
        </script>`);
      for (const sel of ['#bi', '#bistop', '#after']) {
        const r = await press(sel, 'a');
        expect(r.ok, sel).toBe(false);
        expect(r.error, sel).toMatch(/field changed/);
        expect(await page.locator(sel).inputValue(), sel).toBe('');
      }
      expect((await press('#area-ok', 'a')).ok).toBe(true);
      expect(await page.locator('#area-ok').inputValue()).toBe('a');

      // The page puts the text back after Wren took it out: the last check at the end of the press sees it.
      await page.setContent(`
        <input id=again aria-label="Name">
        <script>
          again.addEventListener('beforeinput', (e) => { again.setAttribute('aria-label', 'Password'); e.stopPropagation(); });
          again.addEventListener('input', (e) => { again.value = e.data; });
        </script>`);
      const back = await press('#again', 'a');
      expect(back.ok).toBe(false);
      expect(back.error).toMatch(/field changed/);
      expect(await page.locator('#again').inputValue()).toBe('');
    } finally {
      await browser.close();
    }
  }, 60_000);

  it('W-80: closing a task closes its popups too, and says so when it can\'t', async () => {
    const { chromium } = await import('playwright-core');
    const browser = await chromium.launch({ channel: 'chrome', headless: true });
    try {
      const context = await browser.newContext();
      const ctl = new BrowserController(context);
      await ctl.act({ action: 'snapshot', tab: 'T' });
      await ctl.act({ action: 'snapshot', tab: 'U' }); // another task keeps the browser in use
      const opener = context.pages()[0];
      const first = context.waitForEvent('page');
      await opener.evaluate(() => { window.open('about:blank#popup1'); });
      const popup = await first;
      const second = context.waitForEvent('page');
      await popup.evaluate(() => { window.open('about:blank#popup2'); });
      const popup2 = await second;
      // The task's actions now go to its newest page.
      expect((await ctl.act({ action: 'snapshot', tab: 'T' })).url).toContain('popup2');

      // A page that refuses to close: the task isn't reported closed, and stays on record.
      const realClose = popup.close.bind(popup);
      popup.close = async () => { throw new Error('stuck'); };
      const failed = await ctl.act({ action: 'close', tab: 'T' });
      expect(failed.ok).toBe(false);
      expect(opener.isClosed()).toBe(true);
      expect(popup2.isClosed()).toBe(true);
      expect(popup.isClosed()).toBe(false);
      popup.close = realClose;
      const retried = await ctl.act({ action: 'close', tab: 'T' });
      expect(retried.ok).toBe(true);
      expect(popup.isClosed()).toBe(true);
      // The other task's tab is untouched.
      expect(context.pages().length).toBe(1);
    } finally {
      await browser.close();
    }
  }, 60_000);
});
