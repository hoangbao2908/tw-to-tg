import test from 'node:test';
import assert from 'node:assert/strict';

import { deriveWebhookSecret, handleTelegramUpdate } from '../src/bot.js';
import { fetchProfile, fetchUserMedia, normalizePhotoUrl, parseFxTwitterStatus } from '../src/fx.js';
import worker, { pollAccount, runPoll } from '../src/index.js';
import { buildCaption, needsPhotoDownscale } from '../src/telegram.js';

function createMemoryKv() {
  const store = new Map();
  return {
    async get(key, opts) {
      const val = store.get(key);
      if (val === undefined) return null;
      return opts?.type === 'json' ? JSON.parse(val) : val;
    },
    async put(key, val) {
      store.set(key, String(val));
    },
  };
}

test('normalizePhotoUrl keeps extension and sets requested size', () => {
  assert.equal(
    normalizePhotoUrl('https://pbs.twimg.com/media/Abc.png?name=small', 'orig'),
    'https://pbs.twimg.com/media/Abc.png?name=orig'
  );
  assert.equal(
    normalizePhotoUrl('https://pbs.twimg.com/media/Abc?format=webp&name=medium', 'large'),
    'https://pbs.twimg.com/media/Abc?format=webp&name=large'
  );
});

test('needsPhotoDownscale catches >10000 sum dimensions and buildCaption escapes HTML', () => {
  assert.equal(needsPhotoDownscale({ width: 8000, height: 4501 }), true);
  assert.equal(needsPhotoDownscale({ width: 1920, height: 1080 }), false);

  const caption = buildCaption({
    username: 'NASA',
    authorUsername: 'NASA',
    text: '<script>x</script>',
    url: 'https://x.com/NASA/status/1',
    createdTimestamp: 1700000000,
    isRepost: true,
    media: [{ type: 'photo' }],
  });
  assert.ok(caption.includes('&lt;script&gt;x&lt;/script&gt;'));
  assert.ok(caption.includes('View on X'));
  assert.ok(caption.length <= 1024);

  const viCaption = buildCaption(
    {
      username: 'NASA',
      authorUsername: 'Other',
      text: 'Xin chào',
      url: 'https://x.com/NASA/status/2',
      createdTimestamp: 1700000000,
      isRepost: true,
      media: [{ type: 'photo' }],
    },
    '',
    null,
    'vi'
  );
  assert.ok(viCaption.includes('đăng lại từ'));
  assert.ok(viCaption.includes('Xem bài gốc trên X'));
});

test('parseFxTwitterStatus extracts photos, videos, and gifs', () => {
  const tweet = parseFxTwitterStatus(
    {
      id: '100',
      text: 'Test',
      author: { screen_name: 'NASA' },
      media: {
        all: [
          { type: 'photo', id: 'p1', url: 'https://pbs.twimg.com/media/P1.jpg?name=small', width: 1000, height: 800 },
          { type: 'gif', id: 'g1', url: 'https://video.twimg.com/tweet_video/g.mp4', formats: [] },
        ],
      },
    },
    'NASA',
    new Set(['photo', 'video', 'gif'])
  );
  assert.equal(tweet.media.length, 2);
  assert.equal(tweet.media[0].url, 'https://pbs.twimg.com/media/P1.jpg?name=orig');
});

test('runPoll records baseline on first run, then sends new photo album & oversized video link', async () => {
  const kv = createMemoryKv();
  const tgCalls = [];
  let phase = 1;

  const mockFetch = async (url, init = {}) => {
    const s = String(url);
    if (s.includes('api.fxtwitter.com/2/profile/NASA/media')) {
      const results =
        phase === 1
          ? [
              {
                id: '100',
                text: 'Baseline',
                author: { screen_name: 'NASA' },
                media: { all: [{ type: 'photo', id: 'p100', url: 'https://pbs.twimg.com/media/100.jpg' }] },
              },
            ]
          : [
              {
                id: '102',
                text: 'Big launch video',
                author: { screen_name: 'NASA' },
                media: {
                  all: [
                    {
                      type: 'video',
                      id: 'v102',
                      url: 'https://video.twimg.com/launch.mp4',
                      thumbnail_url: 'https://pbs.twimg.com/media/thumb.jpg',
                      duration: 90,
                      formats: [{ url: 'https://video.twimg.com/launch.mp4', bitrate: 2000000, container: 'mp4' }],
                    },
                  ],
                },
              },
              {
                id: '101',
                text: 'Two photos',
                author: { screen_name: 'NASA' },
                media: {
                  all: [
                    { type: 'photo', id: 'p101a', url: 'https://pbs.twimg.com/media/a.jpg', width: 8000, height: 4501 },
                    { type: 'photo', id: 'p101b', url: 'https://pbs.twimg.com/media/b.jpg', width: 1200, height: 800 },
                  ],
                },
              },
            ];
      return new Response(JSON.stringify({ code: 200, results, cursor: {} }), { status: 200 });
    }

    if (s.includes('video.twimg.com') && init.method === 'HEAD') {
      return new Response(null, { status: 200, headers: { 'content-length': String(30 * 1024 * 1024) } });
    }

    if (s.includes('api.telegram.org/bot')) {
      const method = s.split('/').pop();
      tgCalls.push({ method, body: JSON.parse(init.body) });
      return new Response(JSON.stringify({ ok: true, result: {} }), { status: 200 });
    }

    return new Response('not found', { status: 404 });
  };

  const env = {
    STATE_KV: kv,
    TARGET_ACCOUNTS: 'NASA',
    TELEGRAM_BOT_TOKEN: '123:TEST',
    TELEGRAM_CHAT_ID: '-100123',
  };

  // First run: baseline only, 0 Telegram calls
  const r1 = await runPoll(env, { fetchImpl: mockFetch });
  assert.equal(r1[0].baseline, true);
  assert.equal(tgCalls.length, 0);

  // Second run: delivers 101 (mediaGroup) and 102 (video link card) oldest-first
  phase = 2;
  const r2 = await runPoll(env, { fetchImpl: mockFetch });
  assert.equal(r2[0].deliveredTweets, 2);
  assert.equal(tgCalls.length, 2);
  assert.equal(tgCalls[0].method, 'sendMediaGroup');
  assert.ok(tgCalls[0].body.media[0].media.includes('name=large'));
  assert.ok(tgCalls[0].body.media[1].media.includes('name=orig'));
  assert.equal(tgCalls[1].method, 'sendPhoto');
  assert.ok(tgCalls[1].body.reply_markup.inline_keyboard[0][0].text.includes('Play full video'));
  assert.ok(tgCalls[1].body.reply_markup.inline_keyboard[0][0].url.includes('launch.mp4'));
});

test('bot commands /add, /list, /doc, /remove update KV and drive runPoll dynamically', async () => {
  const kv = createMemoryKv();
  const replies = [];
  const polledUsers = [];

  const mockFetch = async (url, init = {}) => {
    const s = String(url);
    if (s.endsWith('api.fxtwitter.com/NewArtist')) {
      return new Response(JSON.stringify({ code: 200, user: { screen_name: 'NewArtist' } }), { status: 200 });
    }
    if (s.endsWith('api.fxtwitter.com/DoesNotExist')) {
      return new Response(JSON.stringify({ code: 404, message: 'Not found' }), { status: 404 });
    }
    if (s.includes('api.fxtwitter.com/2/profile/')) {
      const m = /\/profile\/([^/]+)\/media/.exec(s);
      if (m) polledUsers.push(decodeURIComponent(m[1]));
      return new Response(JSON.stringify({ code: 200, results: [], cursor: {} }), { status: 200 });
    }
    if (s.includes('api.telegram.org/bot')) {
      const body = JSON.parse(init.body);
      replies.push(body.text);
      return new Response(JSON.stringify({ ok: true, result: {} }), { status: 200 });
    }
    return new Response('not found', { status: 404 });
  };

  const env = {
    STATE_KV: kv,
    TARGET_ACCOUNTS: 'InitialUser',
    TELEGRAM_BOT_TOKEN: '123:TEST',
    TELEGRAM_CHAT_ID: '-100123',
    ADMIN_USER_ID: '42',
  };

  const makeUpdate = (text, userId = 42, chatType = 'private') => ({
    message: { text, from: { id: userId }, chat: { id: userId, type: chatType } },
  });

  // Unauthorized user rejected
  const unauth = await handleTelegramUpdate(makeUpdate('/add @NewArtist', 999), env, { fetchImpl: mockFetch });
  assert.equal(unauth.unauthorized, true);
  assert.equal(replies.length, 0);

  // /id returns user & chat id in private chat
  await handleTelegramUpdate(makeUpdate('/id', 999), env, { fetchImpl: mockFetch });
  assert.ok(replies.at(-1).includes('999'));

  // /add verifies NewArtist, still adds valid unverified handle on FxTwitter 404, rejects invalid syntax
  await handleTelegramUpdate(makeUpdate('/add @NewArtist UnverifiedUser bad!handle'), env, { fetchImpl: mockFetch });
  const addReply = replies.at(-1);
  assert.ok(addReply.includes('✅ Added <b>@NewArtist</b>'));
  assert.ok(addReply.includes('⚠️ Added <b>@UnverifiedUser</b>'));
  assert.ok(addReply.includes('invalid X username'));

  // /doc on toggles KV setting
  await handleTelegramUpdate(makeUpdate('/doc on'), env, { fetchImpl: mockFetch });
  assert.ok(replies.at(-1).includes('ON'));

  // /language vi switches KV language to Vietnamese for both captions and bot replies
  await handleTelegramUpdate(makeUpdate('/language vi'), env, { fetchImpl: mockFetch });
  assert.ok(replies.at(-1).includes('Tiếng Việt (VI)'));

  await handleTelegramUpdate(makeUpdate('/help'), env, { fetchImpl: mockFetch });
  assert.ok(replies.at(-1).includes('Danh sách lệnh Bot tw-to-tg'));

  await handleTelegramUpdate(makeUpdate('/list'), env, { fetchImpl: mockFetch });
  assert.ok(replies.at(-1).includes('Ngôn ngữ: <b>VI</b>'));
  assert.ok(replies.at(-1).includes('Tài khoản đang theo dõi'));

  await handleTelegramUpdate(makeUpdate('/language en'), env, { fetchImpl: mockFetch });
  assert.ok(replies.at(-1).includes('English (EN)'));

  // /list reflects dynamic list & doc status
  await handleTelegramUpdate(makeUpdate('/list'), env, { fetchImpl: mockFetch });
  assert.ok(replies.at(-1).includes('@InitialUser'));
  assert.ok(replies.at(-1).includes('@NewArtist'));
  assert.ok(replies.at(-1).includes('@UnverifiedUser'));
  assert.ok(replies.at(-1).includes('<b>ON</b>'));
  assert.ok(replies.at(-1).includes('Language: <b>EN</b>'));

  // runPoll uses dynamic KV account list
  await runPoll(env, { fetchImpl: mockFetch });
  assert.deepEqual(polledUsers, ['InitialUser', 'NewArtist', 'UnverifiedUser']);

  // /remove drops InitialUser and UnverifiedUser
  await handleTelegramUpdate(makeUpdate('/remove @InitialUser @UnverifiedUser'), env, { fetchImpl: mockFetch });
  assert.ok(replies.at(-1).includes('Removed <b>@InitialUser</b>'));

  polledUsers.length = 0;
  await runPoll(env, { fetchImpl: mockFetch });
  assert.deepEqual(polledUsers, ['NewArtist']);
});

test('bot commands /check and /backfill execute poll handlers and report summary', async () => {
  const kv = createMemoryKv();
  const replies = [];
  const calls = [];

  const mockFetch = async (url, init = {}) => {
    if (String(url).includes('api.telegram.org/bot')) {
      replies.push(JSON.parse(init.body).text);
      return new Response(JSON.stringify({ ok: true, result: {} }), { status: 200 });
    }
    return new Response('not found', { status: 404 });
  };

  const env = {
    STATE_KV: kv,
    TARGET_ACCOUNTS: 'NASA',
    TELEGRAM_BOT_TOKEN: '123:TEST',
    TELEGRAM_CHAT_ID: '-100123',
    ADMIN_USER_ID: '42',
  };

  const runPollFn = async () => {
    calls.push(['check_all']);
    return [{ username: 'NASA', fetched: 5, deliveredTweets: 1, baseline: false }];
  };
  const pollAccountFn = async (username, _state, _env, opts) => {
    calls.push(['poll_one', username, opts.backfill || 0]);
    return { username, fetched: 10, deliveredTweets: 3, baseline: false };
  };

  const msg = (text) => ({ message: { text, from: { id: 42 }, chat: { id: 42, type: 'private' } } });

  await handleTelegramUpdate(msg('/check'), env, { fetchImpl: mockFetch, runPollFn, pollAccountFn });
  assert.ok(replies.at(-1).includes('Check done'));
  assert.ok(replies.at(-1).includes('sent 1 tweet(s)'));

  await handleTelegramUpdate(msg('/backfill @SpaceX 99'), env, { fetchImpl: mockFetch, runPollFn, pollAccountFn });
  assert.deepEqual(calls, [
    ['check_all'],
    ['poll_one', 'SpaceX', 5], // clamped to max 5
  ]);
  assert.ok(replies.at(-1).includes('Backfill done'));
});

test('POST /webhook enforces TRIGGER_KEY secret header', async () => {
  const env = {
    STATE_KV: createMemoryKv(),
    TRIGGER_KEY: 'my-secret!@#123',
    TELEGRAM_BOT_TOKEN: '123:TEST',
    TELEGRAM_CHAT_ID: '-100123',
  };

  assert.equal(deriveWebhookSecret(env), 'my-secret123');

  const badReq = new Request('https://example.workers.dev/webhook', {
    method: 'POST',
    headers: { 'X-Telegram-Bot-Api-Secret-Token': 'wrong' },
    body: JSON.stringify({}),
  });
  const badRes = await worker.fetch(badReq, env, null);
  assert.equal(badRes.status, 401);

  const okReq = new Request('https://example.workers.dev/webhook', {
    method: 'POST',
    headers: { 'X-Telegram-Bot-Api-Secret-Token': 'my-secret123' },
    body: JSON.stringify({}),
  });
  const okRes = await worker.fetch(okReq, env, null);
  assert.equal(okRes.status, 200);
});

test('transient 404 retries and succeeds on /media and fetchProfile', async () => {
  let mediaAttempts = 0;
  let profileAttempts = 0;
  let missingAttempts = 0;

  const mockFetch = async (url) => {
    const s = String(url);
    if (s.includes('/2/profile/NASA/media')) {
      mediaAttempts++;
      if (mediaAttempts === 1) {
        return new Response(JSON.stringify({ code: 404, message: 'Not found' }), { status: 404 });
      }
      return new Response(
        JSON.stringify({
          code: 200,
          results: [
            {
              id: '500',
              text: 'Recovered',
              author: { screen_name: 'NASA' },
              media: { all: [{ type: 'photo', id: 'p500', url: 'https://pbs.twimg.com/media/500.jpg' }] },
            },
          ],
          cursor: {},
        }),
        { status: 200 }
      );
    }
    if (s.endsWith('/SpaceX')) {
      profileAttempts++;
      if (profileAttempts === 1) {
        return new Response(JSON.stringify({ code: 404, message: 'Not found' }), { status: 404 });
      }
      return new Response(
        JSON.stringify({ code: 200, user: { screen_name: 'SpaceX' } }),
        { status: 200 }
      );
    }
    if (s.endsWith('/reallymissing')) {
      missingAttempts++;
      return new Response(JSON.stringify({ code: 404, message: 'Not found' }), { status: 404 });
    }
    return new Response('unexpected', { status: 500 });
  };

  const tweets = await fetchUserMedia('NASA', { fetchImpl: mockFetch, baseDelayMs: 0 });
  assert.equal(mediaAttempts, 2);
  assert.equal(tweets.length, 1);
  assert.equal(tweets[0].tweetId, '500');

  const profile = await fetchProfile('SpaceX', { fetchImpl: mockFetch, baseDelayMs: 0 });
  assert.equal(profileAttempts, 2);
  assert.equal(profile?.screen_name, 'SpaceX');

  const missing = await fetchProfile('reallymissing', { fetchImpl: mockFetch, baseDelayMs: 0 });
  assert.equal(missingAttempts, 3);
  assert.equal(missing, null);
});

test('/addchat and /removechat manage multiple recipients (max 5) and deliver to all of them', async () => {
  const kv = createMemoryKv();
  const replies = [];
  const deliveredToChats = [];

  const mockFetch = async (url, init = {}) => {
    const s = String(url);
    if (s.includes('api.fxtwitter.com/2/profile/NASA/media')) {
      return new Response(
        JSON.stringify({
          code: 200,
          results: [
            {
              id: '900',
              text: 'Multi-chat post',
              author: { screen_name: 'NASA' },
              media: { all: [{ type: 'photo', id: 'p900', url: 'https://pbs.twimg.com/media/900.jpg' }] },
            },
          ],
          cursor: {},
        }),
        { status: 200 }
      );
    }
    if (s.includes('api.telegram.org/bot')) {
      const method = s.split('/').pop();
      const body = JSON.parse(init.body);
      if (method === 'sendMessage') replies.push(body.text);
      if (method === 'sendPhoto') deliveredToChats.push(String(body.chat_id));
      return new Response(JSON.stringify({ ok: true, result: {} }), { status: 200 });
    }
    return new Response('not found', { status: 404 });
  };

  const env = {
    STATE_KV: kv,
    TARGET_ACCOUNTS: 'NASA',
    TELEGRAM_BOT_TOKEN: '123:TEST',
    TELEGRAM_CHAT_ID: '-100111',
    ADMIN_USER_ID: '42',
  };

  // Seed baseline first
  await runPoll(env, { fetchImpl: mockFetch });

  const msg = (text) => ({ message: { text, from: { id: 42 }, chat: { id: 42, type: 'private' } } });

  // Invalid chat ID rejected
  await handleTelegramUpdate(msg('/addchat notanumber'), env, { fetchImpl: mockFetch });
  assert.ok(replies.at(-1).includes('Invalid Chat ID'));

  // /listchat shows initial recipient
  await handleTelegramUpdate(msg('/listchat'), env, { fetchImpl: mockFetch });
  assert.ok(replies.at(-1).includes('-100111'));

  // Forwarded channel message in private chat returns the channel ID
  await handleTelegramUpdate(
    {
      message: {
        from: { id: 42 },
        chat: { id: 42, type: 'private' },
        forward_origin: { type: 'channel', chat: { id: -100888999, title: 'My Channel', type: 'channel' } },
      },
    },
    env,
    { fetchImpl: mockFetch }
  );
  assert.ok(replies.at(-1).includes('-100888999'));
  assert.ok(replies.at(-1).includes('/addchat -100888999'));

  // Add second recipient
  await handleTelegramUpdate(msg('/addchat 222222'), env, { fetchImpl: mockFetch });
  assert.ok(replies.at(-1).includes('Added recipient <code>222222</code>'));

  // Add 3 more to hit max 5, then 6th is rejected
  await handleTelegramUpdate(msg('/addchat 333'), env, { fetchImpl: mockFetch });
  await handleTelegramUpdate(msg('/addchat 444'), env, { fetchImpl: mockFetch });
  await handleTelegramUpdate(msg('/addchat 555'), env, { fetchImpl: mockFetch });
  await handleTelegramUpdate(msg('/addchat 666'), env, { fetchImpl: mockFetch });
  assert.ok(replies.at(-1).includes('Limit reached (5 recipients max'));

  // Remove 333, 444, 555 so only -100111 and 222222 remain
  await handleTelegramUpdate(msg('/removechat 333'), env, { fetchImpl: mockFetch });
  await handleTelegramUpdate(msg('/removechat 444'), env, { fetchImpl: mockFetch });
  await handleTelegramUpdate(msg('/removechat 555'), env, { fetchImpl: mockFetch });

  // Simulate new tweet 901 arriving -> delivered to both -100111 and 222222
  const mockFetchNew = async (url, init = {}) => {
    if (String(url).includes('api.fxtwitter.com/2/profile/NASA/media')) {
      return new Response(
        JSON.stringify({
          code: 200,
          results: [
            {
              id: '901',
              text: 'Broadcast post',
              author: { screen_name: 'NASA' },
              media: { all: [{ type: 'photo', id: 'p901', url: 'https://pbs.twimg.com/media/901.jpg' }] },
            },
          ],
          cursor: {},
        }),
        { status: 200 }
      );
    }
    return mockFetch(url, init);
  };

  await runPoll(env, { fetchImpl: mockFetchNew });
  assert.deepEqual(deliveredToChats, ['-100111', '222222']);
});
