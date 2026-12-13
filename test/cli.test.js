import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, stat, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import {
  apiBase,
  collectInput,
  HELP,
  loadOrder,
  parseHours,
  saveOrder,
  terminalText,
} from '../src/cli.js';

const cities = [{ id: 'nyc', name: 'New York', timezone: 'America/New_York' }];

test('accepts production HTTPS and local HTTP, rejects unsafe bases', () => {
  assert.equal(apiBase(), 'https://rentahuman.ai');
  assert.equal(apiBase('http://localhost:3000'), 'http://localhost:3000');
  for (const value of [
    'http://example.com',
    'https://user:secret@example.com',
    'https://example.com/path',
    'https://example.com?token=a',
  ])
    assert.throws(() => apiBase(value));
});

test('saves private credentials before networking and never overwrites another order', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'renta-line-test-'));
  try {
    const path = join(directory, 'order.json');
    const order = {
      base: 'https://rentahuman.ai',
      token: 'a'.repeat(64),
      input: { city: 'nyc' },
      action: 'checkout',
    };
    await saveOrder(path, order);
    assert.equal((await stat(path)).mode & 0o777, 0o600);
    assert.deepEqual(await loadOrder(path), order);
    await assert.rejects(saveOrder(path, { token: 'b'.repeat(64) }), {
      code: 'EEXIST',
    });
    assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), order);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('strips terminal escape controls from service and user text', () => {
  assert.equal(terminalText('venue\u001b[31m\nnext'), 'venue [31m next');
});

test('points to cities for pricing in HELP and renders dynamic rate in cities', async () => {
  assert.doesNotMatch(HELP, /\$\d/);
  assert.match(HELP, /rentahuman-line cities/);
  const server = createServer((_request, response) => {
    response.setHeader('Content-Type', 'application/json');
    response.end(
      JSON.stringify({
        success: true,
        currency: 'USD',
        hourlyRateCents: 2360,
        minimumAdvanceHours: 12,
        cities,
      })
    );
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    const bin = fileURLToPath(
      new URL('../bin/rentahuman-line.js', import.meta.url)
    );
    const run = promisify(execFile);
    const { stdout } = await run(process.execPath, [bin, 'cities'], {
      env: { ...process.env, RENTAHUMAN_API_URL: base },
    });
    assert.match(
      stdout,
      /\$23\.60 USD\/hour total, fees included\. Pay at least 12 hours ahead\./
    );
    assert.match(stdout, /New York \(nyc\), America\/New_York/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('validates hours locally between 1 and 12 in 0.5-hour increments', () => {
  for (const valid of ['1', '1.5', '2', '11.5', '12'])
    assert.equal(parseHours(valid), Number(valid));
  for (const invalid of ['', '0', '0.5', '12.5', '2.3', 'abc', 'Infinity'])
    assert.throws(() => parseHours(invalid), /1 and 12/);
});

test('recovers a failed checkout using the saved capability and original server', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'renta-line-resume-'));
  const path = join(directory, 'order.json');
  const calls = [];
  let attempts = 0;
  const server = createServer(async (request, response) => {
    if (request.method === 'GET') {
      response.setHeader('Content-Type', 'application/json');
      response.end(JSON.stringify({ success: true, cities }));
      return;
    }
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString() || '{}');
    calls.push({ body, authorization: request.headers.authorization });
    response.setHeader('Content-Type', 'application/json');
    if (body.action === 'quote') {
      response.end(
        JSON.stringify({
          success: true,
          available: true,
          address: '123 Main Street, New York, NY 10001, USA',
          quote: { totalCents: 4720 },
          paymentDeadline: '2026-10-01T01:00Z',
          message: 'Pay to start recruitment.',
        })
      );
    } else if (++attempts === 1) {
      response.statusCode = 503;
      response.end(
        JSON.stringify({
          success: false,
          error: 'Temporary checkout interruption.',
        })
      );
    } else {
      response.end(
        JSON.stringify({
          success: true,
          orderId: 'test-order',
          status: 'checkout',
          checkoutUrl: 'https://checkout.stripe.com/test',
        })
      );
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    const bin = fileURLToPath(
      new URL('../bin/rentahuman-line.js', import.meta.url)
    );
    const run = promisify(execFile);
    const options = {
      env: { ...process.env, TZ: 'Asia/Tokyo', RENTAHUMAN_API_URL: base },
    };
    await assert.rejects(
      run(
        process.execPath,
        [
          bin,
          'book',
          '--city',
          'nyc',
          '--venue',
          'Venue',
          '--address',
          '123 Main Street',
          '--date',
          '2026-10-01',
          '--time',
          '9am',
          '--hours',
          '2',
          '--name',
          'Guest',
          '--email',
          'guest@example.com',
          '--phone',
          '+12125551234',
          '--handoff',
          'Meet at the entrance.',
          '--yes',
          '--json',
          '--order',
          path,
        ],
        options
      ),
      (error) => {
        assert.match(error.stderr, /123 Main Street, New York, NY 10001, USA/);
        assert.match(error.stderr, /Temporary checkout interruption/);
        assert.ok(
          error.stderr.includes(`rentahuman-line resume --order "${path}"`)
        );
        return true;
      }
    );
    const saved = await loadOrder(path);
    assert.equal(saved.input.startsAt, '2026-10-01T13:00:00Z');
    assert.equal(saved.base, base);
    assert.equal((await stat(path)).mode & 0o777, 0o600);
    const resumed = await run(
      process.execPath,
      [bin, 'resume', '--json', '--order', path],
      {
        env: {
          ...process.env,
          RENTAHUMAN_API_URL: 'https://unused.example.com',
        },
      }
    );
    assert.equal(
      JSON.parse(resumed.stdout).checkoutUrl,
      'https://checkout.stripe.com/test'
    );
    assert.equal(calls.length, 3);
    assert.equal(calls[1].authorization, `Bearer ${saved.token}`);
    assert.equal(calls[2].authorization, calls[1].authorization);
    assert.deepEqual(calls[2].body, calls[1].body);
    assert.ok(!resumed.stdout.includes(saved.token));
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await rm(directory, { recursive: true, force: true });
  }
});

test('does not write an order file when quote rejects the venue, and surfaces resume on network drop', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'renta-line-recovery-'));
  const rejectedPath = join(directory, 'rejected.json');
  const droppedPath = join(directory, 'dropped.json');
  let mode = 'reject_quote';
  const server = createServer(async (request, response) => {
    if (request.method === 'GET') {
      response.setHeader('Content-Type', 'application/json');
      response.end(JSON.stringify({ success: true, cities }));
      return;
    }
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString() || '{}');
    response.setHeader('Content-Type', 'application/json');
    if (body.action === 'quote' && mode === 'reject_quote') {
      response.statusCode = 400;
      response.end(
        JSON.stringify({
          success: false,
          error: 'Could not find the venue. Use its full street address.',
        })
      );
      return;
    }
    if (body.action === 'quote') {
      response.end(
        JSON.stringify({
          success: true,
          available: true,
          address: '123 Main Street, New York, NY 10001, USA',
          quote: { totalCents: 4720 },
          paymentDeadline: '2026-10-01T01:00Z',
          message: 'Pay to start recruitment.',
        })
      );
      return;
    }
    request.socket.destroy();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    const bin = fileURLToPath(
      new URL('../bin/rentahuman-line.js', import.meta.url)
    );
    const run = promisify(execFile);
    const baseArgs = [
      bin,
      'book',
      '--city',
      'nyc',
      '--venue',
      'Venue',
      '--address',
      '123 Main Street',
      '--date',
      '2026-10-01',
      '--time',
      '9am',
      '--hours',
      '2',
      '--name',
      'Guest',
      '--email',
      'guest@example.com',
      '--phone',
      '+12125551234',
      '--handoff',
      'Meet at the entrance.',
      '--yes',
    ];
    const options = { env: { ...process.env, RENTAHUMAN_API_URL: base } };
    await assert.rejects(
      run(process.execPath, [...baseArgs, '--order', rejectedPath], options),
      /Could not find the venue/
    );
    await assert.rejects(stat(rejectedPath), { code: 'ENOENT' });

    mode = 'drop_checkout';
    await assert.rejects(
      run(process.execPath, [...baseArgs, '--order', droppedPath], options),
      (error) => {
        assert.ok(
          error.stderr.includes(
            `rentahuman-line resume --order "${droppedPath}"`
          )
        );
        return true;
      }
    );
    assert.equal((await stat(droppedPath)).mode & 0o777, 0o600);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await rm(directory, { recursive: true, force: true });
  }
});

test('preserves definitive 4xx rejections (JSON and plain-text) without resume hints and prints one hint on plain-text 5xx', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'renta-line-http-'));
  const conflictPath = join(directory, '409.json');
  const forbiddenPath = join(directory, '403.json');
  const gatewayPath = join(directory, '502.json');
  let mode = '409';
  const server = createServer(async (request, response) => {
    if (request.method === 'GET') {
      response.setHeader('Content-Type', 'application/json');
      response.end(JSON.stringify({ success: true, cities }));
      return;
    }
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString() || '{}');
    if (body.action === 'quote') {
      response.setHeader('Content-Type', 'application/json');
      response.end(
        JSON.stringify({
          success: true,
          available: true,
          address: '123 Main Street, New York, NY 10001, USA',
          quote: { totalCents: 4720 },
          paymentDeadline: '2026-10-01T01:00Z',
          message: 'Pay to start recruitment.',
        })
      );
      return;
    }
    if (mode === '409') {
      response.statusCode = 409;
      response.setHeader('Content-Type', 'application/json');
      response.end(
        JSON.stringify({
          success: false,
          error: 'This unfinished checkout expired. Create a new order.',
        })
      );
      return;
    }
    if (mode === '403-text') {
      response.statusCode = 403;
      response.setHeader('Content-Type', 'text/plain');
      response.end('Forbidden');
      return;
    }
    response.statusCode = 502;
    response.setHeader('Content-Type', 'text/plain');
    response.end('Bad Gateway');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    const bin = fileURLToPath(
      new URL('../bin/rentahuman-line.js', import.meta.url)
    );
    const run = promisify(execFile);
    const baseArgs = [
      bin,
      'book',
      '--city',
      'nyc',
      '--venue',
      'Venue',
      '--address',
      '123 Main Street',
      '--date',
      '2026-10-01',
      '--time',
      '9am',
      '--hours',
      '2',
      '--name',
      'Guest',
      '--email',
      'guest@example.com',
      '--phone',
      '+12125551234',
      '--handoff',
      'Meet at the entrance.',
      '--yes',
    ];
    const options = { env: { ...process.env, RENTAHUMAN_API_URL: base } };

    await assert.rejects(
      run(process.execPath, [...baseArgs, '--order', conflictPath], options),
      (error) => {
        assert.match(
          error.stderr,
          /Error: This unfinished checkout expired\. Create a new order\.\n$/
        );
        assert.equal(
          (error.stderr.match(/rentahuman-line resume --order/g) ?? []).length,
          0
        );
        return true;
      }
    );

    mode = '403-text';
    await assert.rejects(
      run(process.execPath, [...baseArgs, '--order', forbiddenPath], options),
      (error) => {
        assert.match(error.stderr, /Error: Service returned HTTP 403\.\n$/);
        assert.doesNotMatch(error.stderr, /Retry with resume/);
        assert.equal(
          (error.stderr.match(/rentahuman-line resume --order/g) ?? []).length,
          0
        );
        return true;
      }
    );

    mode = '502-text';
    await assert.rejects(
      run(process.execPath, [...baseArgs, '--order', gatewayPath], options),
      (error) => {
        assert.match(
          error.stderr,
          new RegExp(
            `Error: Service returned HTTP 502\\. Order file saved; resume safely with: rentahuman-line resume --order "${gatewayPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"\\n$`
          )
        );
        assert.equal(
          (error.stderr.match(/rentahuman-line resume --order/g) ?? []).length,
          1
        );
        assert.doesNotMatch(error.stderr, /Retry with resume/);
        return true;
      }
    );
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await rm(directory, { recursive: true, force: true });
  }
});

test('explicit request previews with requestOnly, cleans up 400 failures, and never hijacks status from an earlier valid order', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'renta-line-request-'));
  const xdgConfigHome = join(directory, 'xdg');
  const previousToken = 'a'.repeat(64);
  const { createHash } = await import('node:crypto');
  const previousId = createHash('sha256')
    .update(`line-waiting:${previousToken}`)
    .digest('hex');
  const calls = [];
  let rejectSubmit = false;
  const server = createServer(async (request, response) => {
    response.setHeader('Content-Type', 'application/json');
    if (request.method === 'GET' && request.url === '/api/line-waiting') {
      response.end(
        JSON.stringify({
          success: true,
          minimumAdvanceHours: 12,
          maximumAdvanceDays: 30,
          cities,
        })
      );
      return;
    }
    if (
      request.method === 'GET' &&
      request.url === `/api/line-waiting/${previousId}`
    ) {
      response.end(
        JSON.stringify({
          success: true,
          orderId: previousId,
          status: 'active',
          refundCents: 0,
        })
      );
      return;
    }
    if (request.method === 'GET') {
      response.statusCode = 404;
      response.end(
        JSON.stringify({ success: false, error: 'Order not found.' })
      );
      return;
    }
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString() || '{}');
    calls.push({ action: body.action, requestOnly: body.requestOnly });
    if (body.action === 'quote') {
      if (!body.requestOnly) {
        response.statusCode = 400;
        response.end(
          JSON.stringify({
            success: false,
            error:
              'The venue is outside the selected supported city. Submit a city request instead.',
          })
        );
        return;
      }
      if (!/^\+\d{7,15}$/.test(body.input.phone)) {
        response.statusCode = 400;
        response.end(
          JSON.stringify({
            success: false,
            error: 'Provide a valid international phone number.',
          })
        );
        return;
      }
      response.end(
        JSON.stringify({
          success: true,
          available: false,
          quote: { totalCents: 4720 },
          paymentDeadline: '2026-10-01T01:00Z',
          message: 'Request preview valid.',
        })
      );
      return;
    }
    if (rejectSubmit) {
      response.statusCode = 400;
      response.end(
        JSON.stringify({
          success: false,
          error: 'Content was rejected.',
        })
      );
      return;
    }
    response.end(
      JSON.stringify({
        success: true,
        orderId: 'req-order',
        status: 'requested',
        message: 'Request received.',
      })
    );
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    const previousOrderPath = join(
      xdgConfigHome,
      'rentahuman-line',
      'orders',
      '1700000000000-aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa.json'
    );
    await saveOrder(previousOrderPath, {
      version: 1,
      base,
      token: previousToken,
      input: { city: 'nyc' },
      action: 'checkout',
    });
    const bin = fileURLToPath(
      new URL('../bin/rentahuman-line.js', import.meta.url)
    );
    const run = promisify(execFile);
    const options = {
      env: {
        ...process.env,
        XDG_CONFIG_HOME: xdgConfigHome,
        RENTAHUMAN_API_URL: base,
      },
    };
    const common = [
      bin,
      'request',
      '--city',
      'nyc',
      '--venue',
      'Newark Venue',
      '--address',
      '100 Broad St, Newark, NJ',
      '--date',
      '2026-10-01',
      '--time',
      '9am',
      '--hours',
      '2',
      '--name',
      'Guest',
      '--email',
      'guest@example.com',
      '--handoff',
      'Meet at the entrance.',
      '--yes',
    ];

    // 1. Invalid phone is caught by server quote preview before writing any file.
    await assert.rejects(
      run(process.execPath, [...common, '--phone', '555-1234'], options),
      /international phone number/
    );
    const statusAfterInvalidPhone = await run(
      process.execPath,
      [bin, 'status', '--json'],
      options
    );
    assert.equal(
      JSON.parse(statusAfterInvalidPhone.stdout).orderId,
      previousId
    );

    // 2. A 400 rejection during request submission cleans up its newly written draft file.
    rejectSubmit = true;
    await assert.rejects(
      run(process.execPath, [...common, '--phone', '+12125551234'], options),
      (error) => {
        assert.match(error.stderr, /Error: Content was rejected\.\n$/);
        assert.doesNotMatch(error.stderr, /Order file saved; resume safely/);
        return true;
      }
    );
    const statusAfterSubmit400 = await run(
      process.execPath,
      [bin, 'status', '--json'],
      options
    );
    assert.equal(JSON.parse(statusAfterSubmit400.stdout).orderId, previousId);

    // 3. A valid explicit request succeeds without Places failing.
    rejectSubmit = false;
    const validPath = join(directory, 'valid.json');
    const { stdout, stderr } = await run(
      process.execPath,
      [...common, '--phone', '+12125551234', '--json', '--order', validPath],
      options
    );
    assert.equal(JSON.parse(stdout).status, 'requested');
    assert.match(stderr, /City request only\. No checkout or charge\./);
    assert.deepEqual(calls.slice(-2), [
      { action: 'quote', requestOnly: true },
      { action: 'request', requestOnly: undefined },
    ]);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await rm(directory, { recursive: true, force: true });
  }
});

test('shows delayed payment guidance on status while checkout is open', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'renta-line-status-'));
  const path = join(directory, 'order.json');
  const server = createServer((_request, response) => {
    response.setHeader('Content-Type', 'application/json');
    response.end(
      JSON.stringify({
        success: true,
        orderId: 'test-order',
        status: 'checkout',
        checkoutUrl: 'https://checkout.stripe.com/test',
        refundCents: 0,
      })
    );
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    await saveOrder(path, {
      version: 1,
      base,
      token: 'a'.repeat(64),
      input: { city: 'nyc' },
      action: 'checkout',
    });
    const bin = fileURLToPath(
      new URL('../bin/rentahuman-line.js', import.meta.url)
    );
    const run = promisify(execFile);
    const { stdout } = await run(process.execPath, [
      bin,
      'status',
      '--order',
      path,
    ]);
    assert.match(
      stdout,
      /If you already paid, confirmation can take a moment — check status again before creating a new order\./
    );
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await rm(directory, { recursive: true, force: true });
  }
});

test('prompts for local date, time, and optional notes without asking for an offset', async () => {
  const labels = [];
  const answers = [
    'NYC',
    'Venue',
    '123 Main Street',
    '2026-10-01',
    '2:30pm',
    '2',
    'Guest',
    'guest@example.com',
    '+12125551234',
    'Meet at entrance',
    '',
  ];
  const result = await collectInput(
    {},
    {
      question: async (label) => {
        labels.push(label);
        return answers.shift();
      },
    },
    cities
  );
  assert.equal(result.input.startsAt, '2026-10-01T18:30:00Z');
  assert.equal(result.input.notes, '');
  assert.equal(result.timezone, 'America/New_York');
  assert.match(labels[3], /Date in NYC/);
  assert.match(labels[3], /at least 12 hours ahead/);
  assert.match(labels[4], /Local start time in NYC/);
  assert.match(labels[10], /Optional notes/);
  assert.ok(labels.every((label) => !/UTC|offset|Timezone/.test(label)));
});

test('accepts local --start, preserves legacy timestamps, and requires a zone for other cities', async () => {
  const flags = {
    city: 'nyc',
    venue: 'Venue',
    address: '123 Main Street',
    hours: '2',
    name: 'Guest',
    email: 'guest@example.com',
    phone: '+12125551234',
    handoff: 'Meet at entrance',
  };
  for (const start of [
    '2026-10-01 9am',
    '2026-10-01T09:00',
    'Thursday October 1st, 2026 9am',
  ]) {
    assert.equal(
      (await collectInput({ ...flags, start }, null, cities)).input.startsAt,
      '2026-10-01T13:00:00Z'
    );
  }
  for (const start of ['2026-10-01T09:00-04:00', '2026-10-01T13:00Z']) {
    assert.equal(
      (await collectInput({ ...flags, start }, null, cities)).input.startsAt,
      start
    );
  }
  await assert.rejects(
    collectInput(
      { ...flags, start: '2026-10-01 9am', date: '2026-10-02' },
      null,
      cities
    ),
    /either --start/
  );
  await assert.rejects(
    collectInput(
      {
        ...flags,
        date: '2026-10-01',
        time: '9am',
        timezone: 'America/Los_Angeles',
      },
      null,
      cities
    ),
    /omit --timezone/
  );
  const other = { ...flags, city: 'Montreal', date: '2026-10-01', time: '9am' };
  await assert.rejects(
    collectInput(other, null, cities),
    /--timezone is required/
  );
  await assert.rejects(
    collectInput({ ...other, timezone: 'Moon/Base' }, null, cities),
    /Unknown timezone/
  );
  assert.equal(
    (
      await collectInput(
        { ...other, timezone: 'America/Montreal' },
        null,
        cities
      )
    ).input.startsAt,
    '2026-10-01T13:00:00Z'
  );
});

test('lets an interactive user correct a written date without re-entering the venue', async (t) => {
  const labels = [];
  const answers = [
    'Sunday Sep 12th, 2026',
    '1:00pm',
    'Saturday Sep 12th, 2026',
    '1:00pm',
  ];
  const errors = [];
  t.mock.method(process.stderr, 'write', (value) => {
    errors.push(value);
    return true;
  });
  const result = await collectInput(
    {
      city: 'NYC',
      venue: 'Katz Delicatessen',
      address: '205 E Houston St, New York, NY 10002',
      hours: '2',
      name: 'Guest',
      email: 'guest@example.com',
      phone: '+12125551234',
      handoff: 'Meet at the entrance.',
      notes: '',
    },
    {
      question: async (label) => {
        labels.push(label);
        return answers.shift();
      },
    },
    cities
  );
  assert.equal(result.input.startsAt, '2026-09-12T17:00:00Z');
  assert.equal(result.input.venue, 'Katz Delicatessen');
  assert.equal(labels.length, 4);
  assert.ok(
    labels.every((label) => /Date in NYC|Local start time in NYC/.test(label))
  );
  assert.match(errors.join(''), /weekday does not match/);
});

test('reads and sends chat messages with idempotent retry, and lists saved orders', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'renta-line-chat-'));
  const xdg = join(directory, 'xdg');
  const ordersDir = join(xdg, 'rentahuman-line', 'orders');
  const pathA = join(
    ordersDir,
    '1700000000001-11111111-1111-1111-1111-111111111111.json'
  );
  const pathB = join(
    ordersDir,
    '1700000000002-22222222-2222-2222-2222-222222222222.json'
  );
  const tokenA = 'a'.repeat(64);
  const tokenB = 'b'.repeat(64);
  const receivedKeys = [];
  const receivedBodies = [];
  let postAttempts = 0;
  let statusGets = 0;
  const epochHex = '0123456789ab';

  const server = createServer(async (request, response) => {
    response.setHeader('Content-Type', 'application/json');
    const url = new URL(request.url, 'http://127.0.0.1');
    if (request.method === 'GET' && !url.pathname.endsWith('/messages')) {
      statusGets += 1;
      if (request.headers.authorization === `Bearer ${tokenB}`) {
        response.end(
          JSON.stringify({
            success: true,
            orderId: 'order-b',
            status: 'active',
            message: 'Recruiting a worker for your spot.',
            assignment: {
              state: 'recruiting',
              workerDisplayName: null,
              assignmentEpoch: null,
              messagingAvailable: false,
              messagingClosesAt: null,
              unreadWorkerMessageCount: 0,
            },
          })
        );
        return;
      }
      response.end(
        JSON.stringify({
          success: true,
          orderId: 'order-a',
          status: 'active',
          assignment: {
            state: 'confirmed',
            workerDisplayName: 'Maya',
            assignmentEpoch: epochHex,
            messagingAvailable: true,
            messagingClosesAt: null,
            unreadWorkerMessageCount: 0,
          },
        })
      );
      return;
    }
    if (request.method === 'GET' && url.pathname.endsWith('/messages')) {
      if (request.headers.authorization === `Bearer ${tokenB}`) {
        response.statusCode = 404;
        response.end(
          JSON.stringify({ success: false, error: 'Order not found.' })
        );
        return;
      }
      response.end(
        JSON.stringify({
          success: true,
          orderId: 'order-a',
          assignmentEpoch: epochHex,
          workerDisplayName: 'Maya',
          canSend: true,
          cursor: 'opaque-cursor-1',
          messages: [
            {
              id: 'm1',
              sender: 'worker',
              senderName: 'Maya',
              content: 'Standing in line by the awning.',
              attachments: [
                {
                  kind: 'image',
                  mimeType: 'image/jpeg',
                  name: 'line.jpg',
                  path: '/api/line-waiting/order-a/messages/attachments/opaque-att-1',
                },
              ],
              createdAt: '2026-10-01T13:05:00.000Z',
            },
          ],
          pagination: { count: 1, hasMore: false, nextBefore: null },
        })
      );
      return;
    }
    if (request.method === 'POST' && url.pathname.endsWith('/messages')) {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString() || '{}');
      receivedKeys.push(request.headers['idempotency-key']);
      receivedBodies.push(body);
      if (++postAttempts === 1) {
        response.statusCode = 503;
        response.end(
          JSON.stringify({ success: false, error: 'Temporary outage.' })
        );
        return;
      }
      response.end(
        JSON.stringify({
          success: true,
          orderId: 'order-a',
          assignmentEpoch: epochHex,
          workerDisplayName: 'Maya',
          replayed: false,
          message: {
            id: 'm2',
            sender: 'guest',
            senderName: 'Alex',
            content: body.content,
            attachments: [],
            createdAt: '2026-10-01T13:06:00.000Z',
          },
        })
      );
      return;
    }
    response.statusCode = 404;
    response.end(JSON.stringify({ success: false, error: 'Not found' }));
  });

  await new Promise((resolvePromise) =>
    server.listen(0, '127.0.0.1', resolvePromise)
  );
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    await saveOrder(pathA, {
      version: 1,
      base,
      token: tokenA,
      action: 'checkout',
      input: {
        city: 'nyc',
        venue: 'Katz',
        startsAt: '2026-10-01T13:00:00Z',
        hours: 2,
      },
    });
    await saveOrder(pathB, {
      version: 1,
      base,
      token: tokenB,
      action: 'checkout',
      input: {
        city: 'nyc',
        venue: 'Failed Booking',
        startsAt: '2026-10-02T13:00:00Z',
        hours: 1,
      },
    });

    const bin = fileURLToPath(
      new URL('../bin/rentahuman-line.js', import.meta.url)
    );
    const run = promisify(execFile);
    const env = { ...process.env, XDG_CONFIG_HOME: xdg };

    const listed = await run(process.execPath, [bin, 'orders', '--json'], {
      env,
    });
    const parsedOrders = JSON.parse(listed.stdout).orders;
    assert.equal(parsedOrders.length, 2);
    assert.equal(parsedOrders[0].venue, 'Failed Booking');
    assert.equal(parsedOrders[1].venue, 'Katz');

    // Reading chat on order A prints selected order + worker message + attachment
    const readOut = await run(
      process.execPath,
      [bin, 'chat', '--order', pathA],
      { env }
    );
    assert.match(readOut.stdout, /Order: Katz/);
    assert.match(readOut.stdout, /Chat with Maya/);
    assert.match(readOut.stdout, /Standing in line by the awning/);
    assert.match(readOut.stdout, /\[image\] line\.jpg/);

    // Sending reads 12-hex assignmentEpoch from order status and retries transient 503 with the same epoch-bound key
    const sendOut = await run(
      process.execPath,
      [bin, 'chat', 'Be right there', '--order', pathA, '--json'],
      { env }
    );
    const sent = JSON.parse(sendOut.stdout);
    assert.equal(sent.message.content, 'Be right there');
    assert.equal(statusGets, 1);
    assert.equal(receivedKeys.length, 2);
    assert.equal(receivedKeys[0], receivedKeys[1]);
    assert.ok(receivedKeys[0].startsWith(`${epochHex}.`));
    assert.equal(receivedBodies[0].assignmentEpoch, epochHex);
    assert.equal(receivedBodies[1].assignmentEpoch, epochHex);

    // Manual retry with --key <12-hex-epoch>.<uuid> preserves assignmentEpoch without extra GET
    const retryOut = await run(
      process.execPath,
      [
        bin,
        'chat',
        'Be right there',
        '--order',
        pathA,
        '--key',
        receivedKeys[0],
        '--json',
      ],
      { env }
    );
    assert.equal(JSON.parse(retryOut.stdout).message.content, 'Be right there');
    assert.equal(statusGets, 1);
    assert.equal(receivedBodies[2].assignmentEpoch, epochHex);
    assert.equal(receivedKeys[2], receivedKeys[0]);

    // Unbound or blank --key is rejected locally instead of silently dropping assignmentEpoch
    for (const badKey of ['unbound-key', '', '   ']) {
      await assert.rejects(
        run(
          process.execPath,
          [bin, 'chat', 'Be right there', '--order', pathA, '--key', badKey],
          { env }
        ),
        /Invalid --key value/
      );
    }

    // Fresh send refuses before POST when order status has no confirmed assignmentEpoch
    const postsBefore = receivedBodies.length;
    await assert.rejects(
      run(process.execPath, [bin, 'chat', 'Hello?', '--order', pathB], { env }),
      /Recruiting a worker/
    );
    assert.equal(receivedBodies.length, postsBefore);
  } finally {
    await new Promise((resolvePromise) => server.close(resolvePromise));
    await rm(directory, { recursive: true, force: true });
  }
});

test('re-prompts blank and invalid hours interactively, captures optional notes, and skips notes for quote or --yes', async (t) => {
  const answers = ['', '0.5', '2.3', '2.5', 'Wearing a blue hat'];
  const errors = [];
  t.mock.method(process.stderr, 'write', (value) => {
    errors.push(value);
    return true;
  });
  const baseFlags = {
    city: 'NYC',
    venue: 'Katz Delicatessen',
    address: '205 E Houston St, New York, NY 10002',
    date: '2026-10-01',
    time: '9am',
    name: 'Guest',
    email: 'guest@example.com',
    phone: '+12125551234',
    handoff: 'Meet at the entrance.',
  };
  const result = await collectInput(
    baseFlags,
    {
      question: async () => answers.shift(),
    },
    cities,
    { command: 'book' }
  );
  assert.equal(result.input.hours, 2.5);
  assert.equal(result.input.notes, 'Wearing a blue hat');
  assert.equal(errors.length, 3);

  let quotePrompted = 0;
  const quoteInput = await collectInput(
    { ...baseFlags, hours: '2' },
    {
      question: async () => {
        quotePrompted += 1;
        return 'should not prompt';
      },
    },
    cities,
    { command: 'quote' }
  );
  assert.equal(quotePrompted, 0);
  assert.equal(quoteInput.input.notes, '');

  let yesPrompted = 0;
  const yesInput = await collectInput(
    { ...baseFlags, hours: '2', yes: true },
    {
      question: async () => {
        yesPrompted += 1;
        return 'should not prompt';
      },
    },
    cities,
    { command: 'book' }
  );
  assert.equal(yesPrompted, 0);
  assert.equal(yesInput.input.notes, '');

  await assert.rejects(
    collectInput({ ...baseFlags, hours: '2.3' }, null, cities),
    /1 and 12/
  );
});
