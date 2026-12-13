import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { parseArgs } from 'node:util';

import {
  cityTimezone,
  formatLocalTime,
  hasExplicitOffset,
  localStart,
} from './schedule.js';

export const HELP = `RentAHuman Line Waiting

Commands:
  rentahuman-line cities          Show supported cities and prices
  rentahuman-line quote [flags]   Review a quote without creating an order
  rentahuman-line book [flags]    Prepare an order and get a payment link
  rentahuman-line request [flags] Request another city; no payment
  rentahuman-line status          Check your latest saved order
  rentahuman-line orders          List saved private order files
  rentahuman-line chat [message]  Read replies or message your confirmed worker
  rentahuman-line resume          Retry an interrupted checkout safely

Booking flags (missing values are prompted in an interactive terminal):
  --city NYC --venue "Venue name" --address "Full street address"
  --date tomorrow --time "2pm" --hours 2
  --start "tomorrow 2pm"        Alternative to --date and --time
  --timezone America/Montreal   Required for local times in other cities
  --name "Your name" --email "you@example.com" --phone "+12125551234"
  --handoff "Where and how you will take over" --notes "Optional details"
  --yes                         Confirm the displayed order non-interactively
  --json                        Machine-readable response
  --order /path/to/order.json   Save to or load this private order file

Chat flags:
  --watch                       Poll for new worker replies until stopped
  --key <id>                    Use the printed retry key to avoid sending a duplicate message

Run rentahuman-line cities for current all-in hourly pricing (fees included).
Book and pay at least 12 hours ahead.
1–12 hours, in 30-minute increments; dates up to 30 days ahead.
NYC, Vancouver, Los Angeles, San Francisco, Toronto. Other cities by request.
Dates and times use the selected city's timezone, not your computer's.
Use September 12, Saturday Sep 12th, YYYY-MM-DD, today, or tomorrow.
Times accept 9am, 2:30pm, or 14:30. Optional weekdays must match the date.
Existing --start timestamps with an explicit UTC offset or Z still work.
No login or subscription. Pay once in hosted checkout. No extra hours or
purchases are authorized. Payment starts recruitment; a worker must confirm.
Keep your private order file to check status, chat, and resume without login.
`;

export function apiBase(value = 'https://rentahuman.ai') {
  const url = new URL(value);
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== '/' ||
    (url.protocol !== 'https:' && !(local && url.protocol === 'http:'))
  ) {
    throw new Error(
      'RENTAHUMAN_API_URL must be an HTTPS origin, or HTTP localhost for development.'
    );
  }
  return url.origin;
}

export function terminalText(value) {
  return String(value).replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ');
}

function orderIdForToken(token) {
  return createHash('sha256').update(`line-waiting:${token}`).digest('hex');
}

export function parseHours(value) {
  const text = String(value).trim();
  const hours = Number(text);
  if (
    !text ||
    !Number.isFinite(hours) ||
    hours < 1 ||
    hours > 12 ||
    Math.round(hours * 2) !== hours * 2
  ) {
    throw new Error('Hours must be between 1 and 12 in 0.5-hour increments.');
  }
  return hours;
}

function apiError(
  message,
  { status = 0, errorCode, retryAfter, retryable = true } = {}
) {
  const error = new Error(message);
  error.status = status;
  error.retryable = retryable;
  if (errorCode) error.errorCode = errorCode;
  if (retryAfter) error.retryAfter = retryAfter;
  return error;
}

async function api(base, path, token, body, extraHeaders = {}) {
  let response;
  try {
    response = await fetch(`${base}/api/line-waiting${path}`, {
      method: body ? 'POST' : 'GET',
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(body ? { 'Content-Type': 'application/json' } : {}),
        ...extraHeaders,
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
      redirect: 'error',
      signal: AbortSignal.timeout(60_000),
    });
  } catch (error) {
    throw apiError(error?.message || 'Network request failed.', {
      status: 0,
      retryable: true,
    });
  }
  const retryAfterHeader = Number(response.headers.get('retry-after'));
  const retryAfter =
    Number.isFinite(retryAfterHeader) && retryAfterHeader > 0
      ? retryAfterHeader
      : undefined;
  let data = null;
  try {
    data = await response.json();
  } catch {
    data = null;
  }
  if (!response.ok || !data || typeof data !== 'object' || !data.success) {
    const message =
      data && typeof data === 'object' && typeof data.error === 'string'
        ? data.error
        : `Service returned HTTP ${response.status}.`;
    const errorCode =
      data && typeof data === 'object' && typeof data.error_code === 'string'
        ? data.error_code
        : undefined;
    throw apiError(message, {
      status: response.status,
      errorCode,
      retryAfter,
      retryable:
        response.status < 400 ||
        response.status === 429 ||
        response.status >= 500,
    });
  }
  return data;
}

function ordersDirectory() {
  return join(
    process.env.XDG_CONFIG_HOME || join(homedir(), '.config'),
    'rentahuman-line',
    'orders'
  );
}

async function listOrderPaths() {
  let names;
  try {
    names = await readdir(ordersDirectory());
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  return names
    .filter((name) => /^\d{13}-[a-f0-9-]+\.json$/.test(name))
    .sort()
    .map((name) => join(ordersDirectory(), name));
}

async function latestOrder() {
  const paths = await listOrderPaths();
  if (!paths.length)
    throw new Error(
      'No saved orders. Run rentahuman-line book or pass --order.'
    );
  return paths.at(-1);
}

export async function saveOrder(path, order) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  // Exclusive creation prevents overwriting another order or following a symlink.
  await writeFile(path, `${JSON.stringify(order, null, 2)}\n`, {
    mode: 0o600,
    flag: 'wx',
  });
}

export async function loadOrder(path) {
  const order = JSON.parse(await readFile(path, 'utf8'));
  if (
    !order ||
    typeof order !== 'object' ||
    typeof order.token !== 'string' ||
    !/^[a-f0-9]{64}$/.test(order.token) ||
    !order.input ||
    !['checkout', 'request'].includes(order.action)
  ) {
    throw new Error('Invalid private order file.');
  }
  return { ...order, base: apiBase(order.base) };
}

export async function collectInput(flags, prompt, cities, options = {}) {
  let prompted = false;
  const ask = async (key, label) => {
    let value;
    if (flags[key] !== undefined) {
      value = flags[key];
    } else if (prompt) {
      prompted = true;
      value = await prompt.question(`${label}: `);
    } else {
      value = '';
    }
    if (typeof value !== 'string' || !value.trim())
      throw new Error(`--${key} is required in non-interactive mode.`);
    return value.trim();
  };
  const values = {};
  for (const [key, label] of [
    [
      'city',
      'City (NYC, Vancouver, Los Angeles, San Francisco, Toronto, or another city)',
    ],
    ['venue', 'Venue name'],
    ['address', 'Full street address'],
  ])
    values[key] = await ask(key, label);
  if (
    flags.start !== undefined &&
    (flags.date !== undefined || flags.time !== undefined)
  )
    throw new Error('Use either --start or --date with --time, not both.');
  const knownTimezone = cityTimezone(values.city, cities);
  if (knownTimezone && flags.timezone && flags.timezone !== knownTimezone)
    throw new Error(
      `Times for ${values.city} use ${knownTimezone}; omit --timezone.`
    );
  let timezone = knownTimezone ?? flags.timezone;
  let startsAt;
  if (flags.start && hasExplicitOffset(flags.start.trim())) {
    startsAt = flags.start.trim();
  } else {
    timezone ??= await ask(
      'timezone',
      'Timezone for this city (for example, America/Montreal)'
    );
    // Validate before collecting a date so unsupported zones get a clear error.
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: timezone });
    } catch {
      throw new Error('Unknown timezone. Use a name like America/Montreal.');
    }
    if (flags.start !== undefined) {
      const start = /^(.*?)[T ]+(\d{1,2}(?::\d{2})?\s*(?:am|pm)?)$/i.exec(
        flags.start.trim()
      );
      if (!start)
        throw new Error(
          'Use --start "2026-10-01 9am" or --date 2026-10-01 --time "9am".'
        );
      startsAt = localStart(start[1], start[2], timezone);
    } else {
      do {
        const date = await ask(
          'date',
          `Date in ${values.city} (September 12, YYYY-MM-DD, or tomorrow; at least 12 hours ahead)`
        );
        const time = await ask(
          'time',
          `Local start time in ${values.city} (9am, 2:30pm, or 14:30)`
        );
        try {
          startsAt = localStart(date, time, timezone);
        } catch (error) {
          if (!prompt || flags.date !== undefined || flags.time !== undefined)
            throw error;
          process.stderr.write(
            `${terminalText(error.message)}\nPlease try the date and time again.\n`
          );
        }
      } while (!startsAt);
    }
  }
  let hours;
  do {
    let rawHours;
    if (flags.hours !== undefined) {
      rawHours = flags.hours;
    } else if (prompt) {
      prompted = true;
      rawHours = await prompt.question(
        'How many hours (1–12, half-hour increments): '
      );
    } else {
      throw new Error('--hours is required in non-interactive mode.');
    }
    try {
      hours = parseHours(rawHours);
    } catch (error) {
      if (!prompt || flags.hours !== undefined) throw error;
      process.stderr.write(`${terminalText(error.message)}\n`);
    }
  } while (hours === undefined);
  for (const [key, label] of [
    ['name', 'Your name'],
    ['email', 'Contact email'],
    ['phone', 'Phone with country code (+1...)'],
    ['handoff', 'How and where will you take the worker’s place?'],
  ])
    values[key] = await ask(key, label);
  const shouldPromptNotes =
    flags.notes === undefined &&
    Boolean(prompt) &&
    options.command !== 'quote' &&
    (!flags.yes || prompted);
  const notes =
    flags.notes !== undefined
      ? flags.notes.trim()
      : shouldPromptNotes
        ? ((
            await prompt.question('Optional notes (press Enter to skip): ')
          )?.trim() ?? '')
        : '';
  return {
    timezone,
    input: {
      city: values.city,
      venue: values.venue,
      address: values.address,
      startsAt,
      hours,
      name: values.name,
      email: values.email,
      phone: values.phone,
      handoff: values.handoff,
      notes,
    },
  };
}

function printResult(data, json, path, command) {
  if (json) {
    process.stdout.write(
      `${JSON.stringify({ ...data, ...(path ? { orderFile: path } : {}) })}\n`
    );
    return;
  }
  if (data.orderId)
    process.stdout.write(
      `Order: ${terminalText(data.orderId)}\nStatus: ${terminalText(data.status)}\n`
    );
  if (data.address)
    process.stdout.write(`Venue address: ${terminalText(data.address)}\n`);
  if (data.message) process.stdout.write(`${terminalText(data.message)}\n`);
  if (data.checkoutUrl) {
    process.stdout.write(`\nPay once: ${terminalText(data.checkoutUrl)}\n`);
    if (command === 'status' && data.status === 'checkout')
      process.stdout.write(
        'If you already paid, confirmation can take a moment — check status again before creating a new order.\n'
      );
  }
  if (data.assignment) {
    const a = data.assignment;
    if (a.state === 'confirmed' || a.state === 'completed') {
      process.stdout.write(
        `Worker: ${terminalText(a.workerDisplayName ?? 'Worker')} (${terminalText(a.state)})\n`
      );
      if (a.unreadWorkerMessageCount > 0)
        process.stdout.write(`Unread replies: ${a.unreadWorkerMessageCount}\n`);
      if (a.messagingAvailable)
        process.stdout.write(
          `Chat: rentahuman-line chat${path ? ` --order "${terminalText(path)}"` : ''}\n`
        );
    } else if (a.state === 'pending_confirmation') {
      process.stdout.write(
        'Worker: offer sent, awaiting worker confirmation\n'
      );
    } else if (data.booking) {
      process.stdout.write(
        `Booking: ${terminalText(data.booking.status)}; confirmed workers: ${data.booking.acceptedWorkerCount}\n`
      );
    }
  } else if (data.booking)
    process.stdout.write(
      `Booking: ${terminalText(data.booking.status)}; confirmed workers: ${data.booking.acceptedWorkerCount}\n`
    );
  else if (data.run)
    process.stdout.write(
      `AI run: ${terminalText(data.run.status)}; confirmed workers: ${data.run.acceptedWorkerCount}\n${terminalText(data.run.report?.summary ?? '')}\n`
    );
  if (data.refundCents > 0)
    process.stdout.write(
      `Refund: $${(data.refundCents / 100).toFixed(2)} USD (${terminalText(data.status)})\n`
    );
  if (data.refundReason)
    process.stdout.write(`Refund note: ${terminalText(data.refundReason)}\n`);
  if (path)
    process.stdout.write(
      `Private order file: ${terminalText(path)}\nCheck progress: rentahuman-line status --order "${terminalText(path)}"\n`
    );
}

function formatMessageTime(iso) {
  try {
    return new Intl.DateTimeFormat('en-US', {
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
      timeZoneName: 'short',
    }).format(new Date(iso));
  } catch {
    return iso;
  }
}

function printMessage(msg) {
  const time = formatMessageTime(msg.createdAt);
  const label = msg.sender === 'guest' ? 'You' : msg.senderName || 'Worker';
  process.stdout.write(
    `[${terminalText(time)}] ${terminalText(label)}: ${terminalText(msg.content)}\n`
  );
  if (Array.isArray(msg.attachments)) {
    for (const att of msg.attachments) {
      const name = att.name ? ` ${terminalText(att.name)}` : '';
      process.stdout.write(`  [${terminalText(att.kind)}]${name}\n`);
    }
  }
}

function isRetryableSendError(error) {
  return (
    error?.status === 0 ||
    error?.status === 502 ||
    error?.status === 503 ||
    error?.status === 504
  );
}

const wait = (ms) =>
  new Promise((resolvePromise) => setTimeout(resolvePromise, ms));

const EPOCH_KEY_PATTERN = /^([a-f0-9]{12})\.[0-9a-f-]{8,}$/i;

async function sendChatMessage({ order, id, content, key, path, json }) {
  let effectiveKey;
  let assignmentEpoch;
  if (key !== undefined) {
    effectiveKey = key.trim();
    const match = EPOCH_KEY_PATTERN.exec(effectiveKey);
    if (!match) {
      throw new Error(
        'Invalid --key value. Use the exact retry key printed by a previous send attempt.'
      );
    }
    assignmentEpoch = match[1].toLowerCase();
  } else {
    const state = await api(order.base, `/${id}`, order.token);
    assignmentEpoch = state.assignment?.assignmentEpoch;
    if (!assignmentEpoch) {
      throw new Error(
        state.message || 'Messaging opens once a worker confirms your booking.'
      );
    }
    effectiveKey = `${assignmentEpoch}.${randomUUID()}`;
  }
  const body = { content, assignmentEpoch };
  let lastError;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const data = await api(order.base, `/${id}/messages`, order.token, body, {
        'Idempotency-Key': effectiveKey,
      });
      if (json) {
        process.stdout.write(
          `${JSON.stringify({ ...data, orderFile: path })}\n`
        );
      } else {
        const note = data.replayed ? ' (already sent)' : '';
        process.stdout.write(
          `Sent to ${terminalText(data.workerDisplayName ?? 'Worker')} (${terminalText(formatMessageTime(data.message.createdAt))})${note}\n`
        );
      }
      return;
    } catch (error) {
      lastError = error;
      if (!isRetryableSendError(error) || attempt === 2) break;
      await wait((attempt + 1) * 1000);
    }
  }
  if (isRetryableSendError(lastError)) {
    throw new Error(
      `Could not confirm delivery (${terminalText(lastError.message)}). Re-run your send command with --key ${terminalText(effectiveKey)} to retry safely without duplicating.`
    );
  }
  throw lastError;
}

async function runOrdersCommand(json) {
  const paths = (await listOrderPaths()).toReversed();
  const entries = [];
  for (const path of paths) {
    try {
      const order = await loadOrder(path);
      entries.push({
        orderFile: path,
        orderId: orderIdForToken(order.token),
        action: order.action,
        city: order.input.city,
        venue: order.input.venue,
        startsAt: order.input.startsAt,
        hours: order.input.hours,
      });
    } catch {
      entries.push({ orderFile: path, invalid: true });
    }
  }
  if (json) {
    process.stdout.write(
      `${JSON.stringify({ success: true, orders: entries })}\n`
    );
    return;
  }
  if (!entries.length) {
    process.stdout.write('No saved orders. Run rentahuman-line book.\n');
    return;
  }
  for (const entry of entries) {
    if (entry.invalid) {
      process.stdout.write(`[invalid] ${terminalText(entry.orderFile)}\n`);
    } else {
      process.stdout.write(
        `${terminalText(entry.venue)} (${terminalText(entry.city)}) · ${terminalText(entry.startsAt)} · ${entry.hours}h\n  ${terminalText(entry.orderFile)}\n`
      );
    }
  }
}

function isWaitingForWorkerError(error) {
  return (
    error?.status === 409 &&
    (error?.errorCode === 'assignment_not_confirmed' ||
      error?.errorCode === 'assignment_recruiting')
  );
}

async function runChatCommand({ flags, messageArg }) {
  if (flags.watch && messageArg !== undefined)
    throw new Error(
      'Use rentahuman-line chat --watch to watch replies, or chat "message" to send.'
    );
  const path = flags.order ? resolve(flags.order) : await latestOrder();
  const order = await loadOrder(path);
  const id = orderIdForToken(order.token);

  if (messageArg !== undefined) {
    const content = messageArg.trim();
    if (!content) throw new Error('Message cannot be empty.');
    await sendChatMessage({
      order,
      id,
      content,
      key: flags.key,
      path,
      json: flags.json,
    });
    return;
  }

  let data = null;
  try {
    data = await api(order.base, `/${id}/messages`, order.token);
  } catch (error) {
    if (!flags.watch || !isWaitingForWorkerError(error)) throw error;
  }

  if (flags.json && !flags.watch) {
    process.stdout.write(`${JSON.stringify({ ...data, orderFile: path })}\n`);
    return;
  }

  let epoch = data?.assignmentEpoch ?? null;
  let lastCursor = data?.cursor ?? null;
  let waitingNoticeShown = false;

  if (!flags.json) {
    process.stdout.write(
      `Order: ${terminalText(order.input.venue)} (${terminalText(path)})\n`
    );
    if (!data) {
      process.stdout.write('Waiting for a worker to confirm...\n');
      waitingNoticeShown = true;
    } else {
      process.stdout.write(
        `Chat with ${terminalText(data.workerDisplayName ?? 'Worker')} (confirmed worker)\n`
      );
      if (!data.messages.length) {
        process.stdout.write('No messages yet.\n');
      } else {
        for (const msg of data.messages) printMessage(msg);
      }
    }
  } else if (data) {
    for (const msg of data.messages)
      process.stdout.write(`${JSON.stringify(msg)}\n`);
  }

  if (!flags.watch) return;

  let stopped = false;
  const stop = () => {
    stopped = true;
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  try {
    while (!stopped) {
      await wait(5000);
      if (stopped) break;
      try {
        const query = lastCursor
          ? `?after=${encodeURIComponent(lastCursor)}`
          : '';
        const next = await api(
          order.base,
          `/${id}/messages${query}`,
          order.token
        );
        waitingNoticeShown = false;
        if (next.assignmentEpoch !== epoch) {
          const hadWorker = epoch !== null;
          epoch = next.assignmentEpoch;
          if (!flags.json)
            process.stdout.write(
              hadWorker
                ? `--- New worker confirmed: ${terminalText(next.workerDisplayName ?? 'Worker')} ---\n`
                : `Chat with ${terminalText(next.workerDisplayName ?? 'Worker')} (confirmed worker)\n`
            );
        }
        for (const msg of next.messages) {
          if (flags.json) process.stdout.write(`${JSON.stringify(msg)}\n`);
          else printMessage(msg);
        }
        if (next.cursor) lastCursor = next.cursor;
      } catch (error) {
        if (error?.status === 429) {
          await wait((error.retryAfter ?? 10) * 1000);
          continue;
        }
        if (error?.status === 400 && error?.errorCode === 'invalid_cursor') {
          lastCursor = null;
          continue;
        }
        if (isWaitingForWorkerError(error)) {
          if (!waitingNoticeShown && !flags.json) {
            process.stdout.write(`${terminalText(error.message)}\n`);
            waitingNoticeShown = true;
          }
          continue;
        }
        if (
          error?.status === 409 ||
          error?.status === 403 ||
          error?.status === 404
        ) {
          throw error;
        }
        process.stderr.write(
          `Transient poll error: ${terminalText(error.message)}. Retrying...\n`
        );
      }
    }
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  }
}

export async function main(args = process.argv.slice(2)) {
  const { values: flags, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      help: { type: 'boolean', short: 'h' },
      yes: { type: 'boolean' },
      json: { type: 'boolean' },
      watch: { type: 'boolean' },
      key: { type: 'string' },
      city: { type: 'string' },
      venue: { type: 'string' },
      address: { type: 'string' },
      start: { type: 'string' },
      date: { type: 'string' },
      time: { type: 'string' },
      timezone: { type: 'string' },
      hours: { type: 'string' },
      name: { type: 'string' },
      email: { type: 'string' },
      phone: { type: 'string' },
      handoff: { type: 'string' },
      notes: { type: 'string' },
      order: { type: 'string' },
    },
  });
  const command = positionals[0] ?? 'book';
  if (flags.help || command === 'help') {
    process.stdout.write(HELP);
    return;
  }
  const knownCommands = [
    'cities',
    'quote',
    'book',
    'request',
    'status',
    'orders',
    'chat',
    'resume',
  ];
  const maxPositionals = command === 'chat' ? 2 : 1;
  if (positionals.length > maxPositionals || !knownCommands.includes(command))
    throw new Error('Unknown command. Run rentahuman-line --help.');
  if (command === 'orders') {
    await runOrdersCommand(flags.json);
    return;
  }
  if (command === 'chat') {
    await runChatCommand({ flags, messageArg: positionals[1] });
    return;
  }
  if (command === 'status' || command === 'resume') {
    const path = flags.order ? resolve(flags.order) : await latestOrder();
    const order = await loadOrder(path);
    const id = orderIdForToken(order.token);
    const data =
      command === 'resume'
        ? await api(order.base, '', order.token, {
            action: order.action,
            input: order.input,
          })
        : await api(order.base, `/${id}`, order.token);
    printResult(data, flags.json, path, command);
    return;
  }
  const base = apiBase(process.env.RENTAHUMAN_API_URL);
  if (command === 'cities') {
    const data = await api(base, '');
    if (flags.json) printResult(data, true);
    else {
      const rate =
        typeof data.hourlyRateCents === 'number'
          ? `$${(data.hourlyRateCents / 100).toFixed(2)} ${terminalText(data.currency ?? 'USD')}/hour`
          : 'All-in hourly rate';
      const notice =
        typeof data.minimumAdvanceHours === 'number'
          ? data.minimumAdvanceHours
          : 12;
      process.stdout.write(
        `${rate} total, fees included. Pay at least ${notice} hours ahead.\n`
      );
      for (const city of data.cities)
        process.stdout.write(
          `${terminalText(city.name)} (${terminalText(city.id)}), ${terminalText(city.timezone)}\n`
        );
      process.stdout.write('Other cities: rentahuman-line request\n');
    }
    return;
  }
  const prompt =
    process.stdin.isTTY && !flags.json
      ? createInterface({ input: process.stdin, output: process.stderr })
      : null;
  try {
    const catalog = await api(base, '');
    const { input, timezone } = await collectInput(
      flags,
      prompt,
      catalog.cities,
      { command }
    );
    const token = randomBytes(32).toString('hex');
    const quote = await api(base, '', token, {
      action: 'quote',
      ...(command === 'request' ? { requestOnly: true } : {}),
      input,
    });
    if (command === 'quote') {
      printResult(quote, flags.json);
      if (!flags.json)
        process.stdout.write(
          `Start: ${formatLocalTime(input.startsAt, timezone)}\nTotal: $${(quote.quote.totalCents / 100).toFixed(2)} USD\n`
        );
      return;
    }
    const requestOnly = command === 'request' || !quote.available;
    const displayAddress = quote.address ?? input.address;
    const summaryDetails = requestOnly
      ? 'City request only. No checkout or charge. Contact support@rentahuman.ai with your order ID after saving.'
      : `Total: $${(quote.quote.totalCents / 100).toFixed(2)} USD, fees included. Pay by ${formatLocalTime(quote.paymentDeadline, timezone)}.\n${terminalText(quote.message)}`;
    process.stderr.write(
      `\n${terminalText(input.venue)}, ${terminalText(displayAddress)}, ${terminalText(input.city)}\n${formatLocalTime(input.startsAt, timezone)} for ${input.hours} hours\n${summaryDetails}\n`
    );
    if (!flags.yes) {
      if (!prompt)
        throw new Error(
          'Review with quote, then pass --yes to prepare the order. Payment is completed separately in hosted checkout.'
        );
      if (
        (await prompt.question('Prepare this order? [y/N] '))
          .trim()
          .toLowerCase() !== 'y'
      )
        return;
    }
    const path = flags.order
      ? resolve(flags.order)
      : join(ordersDirectory(), `${Date.now()}-${randomUUID()}.json`);
    const action = requestOnly ? 'request' : 'checkout';
    await saveOrder(path, { version: 1, base, token, input, action });
    process.stderr.write(`Saved private order to ${terminalText(path)}.\n`);
    try {
      printResult(
        await api(base, '', token, { action, input }),
        flags.json,
        path,
        command
      );
    } catch (error) {
      if (
        error &&
        (error.status === 400 || error.status === 413 || error.status === 422)
      ) {
        await unlink(path).catch(() => {});
        throw error;
      }
      if (error && error.retryable === false) throw error;
      const detail = error instanceof Error ? error.message : String(error);
      const separator = /[.!?]$/.test(detail) ? '' : '.';
      throw new Error(
        `${detail}${separator} Order file saved; resume safely with: rentahuman-line resume --order "${terminalText(path)}"`,
        { cause: error }
      );
    }
  } finally {
    prompt?.close();
  }
}
