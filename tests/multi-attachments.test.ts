import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { test } from 'node:test';
import {
  createRuntimeRegistry,
  defineRuntime,
  type InputImage,
  type PromptOptions,
  type Session,
} from '@botiverse/oar';
import { scriptedRuntime } from '@botiverse/oar/testing';
import {
  parseContextAttachment,
  parseDeliveryContextResponse,
} from '../src/index.js';
import {
  DEFAULT_ATTACHMENT_DOWNLOAD_TIMEOUT_MS,
  DEFAULT_ATTACHMENT_MAX_BYTES,
  HttpWsServerAdapter,
  parseTrigger,
} from '../src/adapters/http-ws-server-adapter.js';
import { OarRuntimeAdapter } from '../src/adapters/oar-runtime-adapter.js';
import { HostRuntime } from '../src/core/host-runtime.js';
import { HostStateStore } from '../src/core/host-state-store.js';
import {
  AttachmentDownloadError,
  isAttachmentUnavailableError,
  type BotTrigger,
  type ContextMessage,
  type DeliveryContextResponse,
  type TriggerScope,
} from '../src/ports/host-server-port.js';
import { scriptedOar } from './fakes/scripted-oar.js';
import { InMemoryServerAdapter } from './fakes/in-memory-server-adapter.js';

const GROUP_TEMPLATE =
  '你是群聊「{{roomName}}」中的成员「{{botDisplayName}}」。请结合下方群聊上下文与引用内容，自然、准确地回复当前触发消息。\n\n' +
  '{{contextMessages}}\n\n' +
  '{{quotedMessage}}\n\n' +
  '【当前消息（来自 {{senderDisplayName}}）】\n' +
  '{{currentMessage}}';

function makeTempHome(prefix: string): string {
  return mkdtempSync(join(tmpdir(), `aichat-624-${prefix}-`));
}

function makeTriggerBase(
  overrides: Partial<BotTrigger> & {
    deliveryId: string;
    botId: string;
    scope: TriggerScope;
    message: BotTrigger['message'];
  },
): BotTrigger {
  return {
    ownerAccountId: 'u_owner_01',
    roomId: overrides.scope.kind === 'group' ? overrides.scope.groupId : 'rm_direct_01',
    frameworkId: 'claude',
    modelId: 'claude-sonnet-4-5',
    reasoningEffort: 'medium',
    persona: null,
    contextGeneration: '1',
    targetMemberEpoch: 1,
    connectionEpoch: 'ep_1',
    handoverDeadline: new Date(Date.now() + 60_000).toISOString(),
    triggerUserId: 'u_alice',
    ...overrides,
  };
}

function makeGroupContext(
  overrides: Partial<DeliveryContextResponse> & { deliveryId: string },
): DeliveryContextResponse {
  return {
    roomId: 'r_group_624',
    roomType: 'GROUP',
    roomName: '多附件测试群',
    botId: 'bot_multi',
    botDisplayName: 'Multi Bot',
    triggerSenderId: 'u_alice',
    triggerSenderDisplayName: 'Alice',
    triggerMessageSeq: '200',
    effectiveAfterSeq: '0',
    targetMemberEpoch: '1',
    promptTemplate: GROUP_TEMPLATE,
    contextMessages: [],
    quotedMessage: null,
    ...overrides,
  };
}

// ============================================================================
// #624 Test 1: Multi-attachment loop parsing, download, collision-free safe
// temp naming, >2 images ordered forwarding to OAR, FILE local path injection,
// MIXED history rendering, BotHistory isolation, and finally cleanup.
// ============================================================================
test('#624 Test 1: Multi-attachment MIXED/IMAGE/FILE/TEXT loop downloads <=5 quoted + <=5 trigger attachments with ordered images and finally cleanup', async () => {
  const home = makeTempHome('multi-loop');
  try {
    const store = new HostStateStore(join(home, 'host.sqlite'));
    const server = new InMemoryServerAdapter('h_624_multi');

    const capturedPrompts: string[] = [];
    const capturedImages: InputImage[][] = [];
    const observedTempDirs = new Set<string>();
    const observedFilePaths: string[] = [];

    const baseScripted = scriptedRuntime({
      id: 'vision-624',
      turn: (t) => {
        t.say('multi-attachments-processed');
      },
    });
    const spyVisionRuntime = defineRuntime({
      id: 'vision-624',
      brand: { name: 'Vision 624', icon: null },
      session: async (installation, options) => {
        const real = await baseScripted.session(installation, options);
        const wrapped: Session = {
          ...real,
          capabilities: { ...real.capabilities, images: true },
          prompt: async (input: string, opts?: PromptOptions) => {
            capturedPrompts.push(input);
            const imgs = opts?.images ? [...opts.images] : [];
            capturedImages.push(imgs);
            for (const img of imgs) {
              assert.equal(existsSync(img.path), true, `Image must exist during turn: ${img.path}`);
              observedTempDirs.add(dirname(img.path));
            }
            const filePathMatches = [...input.matchAll(/本地路径: ([^\]]+)/g)];
            for (const match of filePathMatches) {
              const p = match[1];
              assert.equal(existsSync(p), true, `File must exist during turn: ${p}`);
              observedFilePaths.push(p);
              observedTempDirs.add(dirname(p));
            }
            return real.prompt(input, opts);
          },
        };
        return wrapped;
      },
    });

    const host = new HostRuntime({
      hostId: 'h_624_multi',
      aichatHome: home,
      server,
      runtime: new OarRuntimeAdapter({ registry: createRuntimeRegistry([spyVisionRuntime]) }),
      store,
      ackRetryDelayMs: 10,
      outboxPollIntervalMs: 50,
    });
    await host.start();
    await host.waitForIdle();

    const groupScope: TriggerScope = { kind: 'group', groupId: 'r_group_624', topicId: null };

    const histTextMsg: ContextMessage = {
      messageId: 'm_190',
      seq: '190',
      senderId: 'u_bob',
      senderType: 'HUMAN',
      senderDisplayName: 'Bob',
      kind: 'TEXT',
      body: { text: '先同步背景' },
      inReplyTo: null,
      committedAt: '2026-12-26T00:01:00.000Z',
    };
    const histMixedWithText: ContextMessage = {
      messageId: 'm_191',
      seq: '191',
      senderId: 'u_bob',
      senderType: 'HUMAN',
      senderDisplayName: 'Bob',
      kind: 'MIXED',
      body: {
        text: '历史图文消息',
        attachments: [
          {
            kind: 'IMAGE',
            attachmentId: 'att_hist_1',
            fileName: 'hist-diagram.png',
            contentType: 'image/png',
            byteSize: 100,
          },
          {
            kind: 'FILE',
            attachmentId: 'att_hist_2',
            fileName: 'hist-notes.md',
            contentType: 'text/markdown',
            byteSize: 200,
          },
        ],
      },
      inReplyTo: null,
      committedAt: '2026-12-26T00:02:00.000Z',
    };
    const histMixedBlankText: ContextMessage = {
      messageId: 'm_192',
      seq: '192',
      senderId: 'u_carol',
      senderType: 'HUMAN',
      senderDisplayName: 'Carol',
      kind: 'MIXED',
      body: {
        text: '   \n\t  ',
        attachments: [
          {
            kind: 'IMAGE',
            attachmentId: 'att_hist_3',
            fileName: 'only1.png',
            contentType: 'image/png',
            byteSize: 150,
          },
          {
            kind: 'IMAGE',
            attachmentId: 'att_hist_4',
            fileName: 'only2.png',
            contentType: 'image/png',
            byteSize: 160,
          },
        ],
      },
      inReplyTo: null,
      committedAt: '2026-12-26T00:03:00.000Z',
    };

    // Quoted message with 5 attachments (3 IMAGE + 2 FILE, including duplicate filename & path traversal)
    const quotedMixed: ContextMessage = {
      messageId: 'm_195',
      seq: '195',
      senderId: 'u_bob',
      senderType: 'HUMAN',
      senderDisplayName: 'Bob',
      kind: 'MIXED',
      body: {
        text: '这是引用的多附件消息',
        attachments: [
          {
            kind: 'IMAGE',
            attachmentId: 'att_q_1',
            fileName: 'shot.png',
            contentType: 'image/png',
            byteSize: 10,
          },
          {
            kind: 'IMAGE',
            attachmentId: 'att_q_2',
            fileName: 'shot.png', // intentional filename collision
            contentType: 'image/png',
            byteSize: 11,
          },
          {
            kind: 'FILE',
            attachmentId: 'att_q_3',
            fileName: '../../etc/passwd', // path traversal attempt
            contentType: 'text/plain',
            byteSize: 12,
          },
          {
            kind: 'IMAGE',
            attachmentId: 'att_q_4',
            fileName: 'arch.webp',
            contentType: 'image/webp',
            byteSize: 13,
          },
          {
            kind: 'FILE',
            attachmentId: 'att_q_5',
            fileName: 'spec.pdf',
            contentType: 'application/pdf',
            byteSize: 14,
          },
        ],
      },
      inReplyTo: null,
      committedAt: '2026-12-26T00:04:00.000Z',
    };

    server.setDeliveryContext(
      'del_multi_1',
      makeGroupContext({
        deliveryId: 'del_multi_1',
        contextMessages: [histTextMsg, histMixedWithText, histMixedBlankText],
        quotedMessage: quotedMixed,
      }),
    );

    // Seed bytes for 5 quoted + 5 trigger attachments
    const payloads: Record<string, string> = {
      att_q_1: 'Q_IMG_1',
      att_q_2: 'Q_IMG_2',
      att_q_3: 'Q_FILE_TRAVERSAL',
      att_q_4: 'Q_IMG_4',
      att_q_5: 'Q_FILE_PDF',
      att_c_1: 'C_IMG_1',
      att_c_2: 'C_FILE_CSV',
      att_c_3: 'C_IMG_3',
      att_c_4: 'C_IMG_4',
      att_c_5: 'C_FILE_LOG',
    };
    for (const [attId, content] of Object.entries(payloads)) {
      server.setAttachment('del_multi_1', attId, Buffer.from(content));
    }

    // Current trigger message with 5 attachments (3 IMAGE + 2 FILE) + text
    server.emitTrigger(
      makeTriggerBase({
        deliveryId: 'del_multi_1',
        botId: 'bot_multi',
        scope: groupScope,
        frameworkId: 'vision-624',
        modelId: null,
        reasoningEffort: null,
        message: {
          messageId: 'm_200',
          seq: '200',
          senderId: 'u_alice',
          senderType: 'HUMAN',
          kind: 'MIXED',
          body: {
            text: '@Multi 请对比全部 6 张图片并检查 4 个文件',
            attachments: [
              {
                kind: 'IMAGE',
                attachmentId: 'att_c_1',
                fileName: 'shot.png',
                contentType: 'image/png',
                byteSize: 21,
              },
              {
                kind: 'FILE',
                attachmentId: 'att_c_2',
                fileName: 'metrics.csv',
                contentType: 'text/csv',
                byteSize: 22,
              },
              {
                kind: 'IMAGE',
                attachmentId: 'att_c_3',
                fileName: 'error.jpg',
                contentType: 'image/jpeg',
                byteSize: 23,
              },
              {
                kind: 'IMAGE',
                attachmentId: 'att_c_4',
                fileName: 'trace.png',
                contentType: 'image/png',
                byteSize: 24,
              },
              {
                kind: 'FILE',
                attachmentId: 'att_c_5',
                fileName: '..\\windows\\app.log',
                contentType: 'text/plain',
                byteSize: 25,
              },
            ],
          },
          mentions: ['bot_multi'],
          inReplyTo: 'm_195',
          committedAt: '2026-12-26T00:05:00.000Z',
        },
      }),
    );

    await host.waitForIdle();

    assert.equal(store.getDelivery('del_multi_1')?.state, 'COMPLETED');
    // Historical attachments MUST NOT be downloaded; only 5 quoted + 5 trigger downloaded in order
    assert.deepEqual(
      server.attachmentDownloads.map((d) => d.attachmentId),
      [
        'att_q_1',
        'att_q_2',
        'att_q_3',
        'att_q_4',
        'att_q_5',
        'att_c_1',
        'att_c_2',
        'att_c_3',
        'att_c_4',
        'att_c_5',
      ],
    );

    // 6 images forwarded to OAR in exact order (3 quoted + 3 current), exceeding old 2-image cap
    assert.equal(capturedImages.length, 1);
    assert.equal(capturedImages[0].length, 6);
    const imgBasenames = capturedImages[0].map((img) => basename(img.path));
    assert.equal(new Set(imgBasenames).size, 6, 'Colliding filenames must map to unique temp paths');
    assert.ok(imgBasenames[0].startsWith('quoted-1-att_q_1-'));
    assert.ok(imgBasenames[1].startsWith('quoted-2-att_q_2-'));
    assert.ok(imgBasenames[2].startsWith('quoted-4-att_q_4-'));
    assert.ok(imgBasenames[3].startsWith('current-1-att_c_1-'));
    assert.ok(imgBasenames[4].startsWith('current-3-att_c_3-'));
    assert.ok(imgBasenames[5].startsWith('current-4-att_c_4-'));

    // 4 non-image FILEs injected as safe local paths (never entering images[] and never escaping tempDir)
    assert.equal(observedFilePaths.length, 4);
    assert.equal(observedTempDirs.size, 1);
    const [singleTempDir] = [...observedTempDirs];
    for (const filePath of observedFilePaths) {
      assert.equal(dirname(filePath), singleTempDir, 'Sanitized file path must stay inside temp dir');
      assert.equal(basename(filePath).includes('..'), false);
      assert.equal(basename(filePath).includes('/'), false);
      assert.equal(basename(filePath).includes('\\'), false);
    }

    // Verify rendered prompt sections
    const prompt = capturedPrompts[0];
    assert.ok(prompt.includes('历史图文消息\n[图片: hist-diagram.png, attachmentId=att_hist_1]\n[文件: hist-notes.md, attachmentId=att_hist_2]'));
    assert.ok(prompt.includes('Carol [HUMAN] (u_carol): [图片: only1.png, attachmentId=att_hist_3]\n[图片: only2.png, attachmentId=att_hist_4]'));
    assert.ok(prompt.includes('这是引用的多附件消息'));
    assert.ok(prompt.includes('[图1: 引用图片 shot.png]'));
    assert.ok(prompt.includes('[图2: 引用图片 shot.png]'));
    assert.ok(prompt.includes('[图3: 引用图片 arch.webp]'));
    assert.ok(prompt.includes('[引用文件: ../../etc/passwd, 本地路径: '));
    assert.ok(prompt.includes('[引用文件: spec.pdf, 本地路径: '));
    assert.ok(prompt.includes('@Multi 请对比全部 6 张图片并检查 4 个文件'));
    assert.ok(prompt.includes('[图4: 当前消息图片 shot.png]'));
    assert.ok(prompt.includes('[图5: 当前消息图片 error.jpg]'));
    assert.ok(prompt.includes('[图6: 当前消息图片 trace.png]'));
    assert.ok(prompt.includes('[文件: metrics.csv, 本地路径: '));
    assert.ok(prompt.includes('[文件: ..\\windows\\app.log, 本地路径: '));

    // Temp directory MUST be completely removed in finally
    assert.equal(existsSync(singleTempDir), false, 'Temp directory must be removed in finally');

    // BotHistory prompt_text stays raw trigger summary (no rendered context/quote leakage)
    const deliveryRec = store.getDelivery('del_multi_1')!;
    assert.ok(deliveryRec.promptText.includes('@Multi 请对比全部 6 张图片并检查 4 个文件'));
    assert.equal(deliveryRec.promptText.includes('【近期群聊记录】'), false);
    assert.equal(deliveryRec.promptText.includes('【引用的消息】'), false);

    await host.stop();
    store.close();
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

// ============================================================================
// #624 Test 2: Remove sha256 requirement in parseTrigger() and
// parseContextAttachment(), silently ignore legacy sha256, and enforce MIXED
// schema boundaries (1..5 attachments, blank text treated as no text).
// ============================================================================
test('#624 Test 2: parseTrigger and parseContextAttachment accept payloads without sha256, ignore legacy sha256, and validate MIXED bounds', () => {
  const baseTriggerPayload = {
    deliveryId: 'del_sha_01',
    roomId: 'r_group_001',
    botId: 'bot_alpha',
    connectionEpoch: 'ce_01',
    scope: { kind: 'group', groupId: 'r_group_001', topicId: null },
    ownerAccountId: 'u_owner',
    frameworkId: 'claude',
    modelId: 'claude-sonnet-4-5',
    reasoningEffort: 'medium',
    persona: null,
    contextGeneration: '1',
    targetMemberEpoch: '1',
    handoverDeadline: '2026-12-26T01:00:00.000Z',
    triggerUserId: 'u_alice',
  };

  // 1. Single IMAGE without sha256 and without expiresAt
  const parsedNoSha = parseTrigger({
    ...baseTriggerPayload,
    message: {
      messageId: 'm_1',
      seq: '1',
      senderId: 'u_alice',
      senderType: 'HUMAN',
      kind: 'IMAGE',
      body: {
        attachmentId: 'att_1',
        fileName: 'clean.png',
        contentType: 'image/png',
        byteSize: 1024,
      },
      committedAt: '2026-12-26T00:10:00.000Z',
    },
  });
  assert.ok(parsedNoSha);
  assert.equal(parsedNoSha.message.kind, 'IMAGE');
  assert.equal(parsedNoSha.message.body.attachmentId, 'att_1');
  assert.equal('sha256' in parsedNoSha.message.body, false);

  // 2. Legacy FILE with residual sha256 -> accepted and sha256 silently ignored
  const parsedLegacySha = parseTrigger({
    ...baseTriggerPayload,
    message: {
      messageId: 'm_2',
      seq: '2',
      senderId: 'u_alice',
      senderType: 'HUMAN',
      kind: 'FILE',
      body: {
        attachmentId: 'att_2',
        fileName: 'legacy.pdf',
        contentType: 'application/pdf',
        byteSize: 2048,
        sha256: 'deadbeef'.repeat(8),
        expiresAt: '2026-12-29T00:00:00.000Z',
      },
      committedAt: '2026-12-26T00:11:00.000Z',
    },
  });
  assert.ok(parsedLegacySha);
  assert.equal(parsedLegacySha.message.kind, 'FILE');
  assert.equal('sha256' in parsedLegacySha.message.body, false);

  // 3. MIXED with whitespace-only text + 2 attachments (one with legacy sha256, one without)
  const parsedMixedBlank = parseTrigger({
    ...baseTriggerPayload,
    message: {
      messageId: 'm_3',
      seq: '3',
      senderId: 'u_alice',
      senderType: 'HUMAN',
      kind: 'MIXED',
      body: {
        text: '   \n\t  ',
        attachments: [
          {
            kind: 'IMAGE',
            attachmentId: 'att_m1',
            fileName: 'a.png',
            contentType: 'image/png',
            byteSize: 512,
          },
          {
            kind: 'FILE',
            attachmentId: 'att_m2',
            fileName: 'b.txt',
            contentType: 'text/plain',
            byteSize: 64,
            sha256: 'legacy-ignored',
          },
        ],
      },
      committedAt: '2026-12-26T00:12:00.000Z',
    },
  });
  assert.ok(parsedMixedBlank);
  assert.equal(parsedMixedBlank.message.kind, 'MIXED');
  assert.equal(parsedMixedBlank.message.body.text, undefined);
  assert.equal(parsedMixedBlank.message.body.attachments.length, 2);
  assert.equal('sha256' in parsedMixedBlank.message.body.attachments[1], false);

  // 4. MIXED boundary enforcement: 5 allowed, 0 or 6 rejected, invalid item kind rejected
  const fiveAtts = Array.from({ length: 5 }, (_, idx) => ({
    kind: idx % 2 === 0 ? 'IMAGE' : 'FILE',
    attachmentId: `att_${idx + 1}`,
    fileName: `f_${idx + 1}.bin`,
    contentType: idx % 2 === 0 ? 'image/png' : 'application/octet-stream',
    byteSize: 100 + idx,
  }));
  const parsedFive = parseTrigger({
    ...baseTriggerPayload,
    message: {
      messageId: 'm_5',
      seq: '5',
      senderId: 'u_alice',
      kind: 'MIXED',
      body: { text: '五个附件', attachments: fiveAtts },
      committedAt: '2026-12-26T00:13:00.000Z',
    },
  });
  assert.ok(parsedFive);
  assert.equal(parsedFive.message.kind, 'MIXED');
  assert.equal(parsedFive.message.body.attachments.length, 5);

  assert.equal(
    parseTrigger({
      ...baseTriggerPayload,
      message: {
        messageId: 'm_0',
        seq: '6',
        senderId: 'u_alice',
        kind: 'MIXED',
        body: { text: '空附件', attachments: [] },
        committedAt: '2026-12-26T00:13:00.000Z',
      },
    }),
    null,
  );
  assert.equal(
    parseTrigger({
      ...baseTriggerPayload,
      message: {
        messageId: 'm_6',
        seq: '7',
        senderId: 'u_alice',
        kind: 'MIXED',
        body: {
          text: '超限',
          attachments: [
            ...fiveAtts,
            {
              kind: 'FILE',
              attachmentId: 'att_6',
              fileName: 'extra.bin',
              contentType: 'application/octet-stream',
              byteSize: 10,
            },
          ],
        },
        committedAt: '2026-12-26T00:13:00.000Z',
      },
    }),
    null,
  );
  assert.equal(
    parseTrigger({
      ...baseTriggerPayload,
      message: {
        messageId: 'm_bad_kind',
        seq: '8',
        senderId: 'u_alice',
        kind: 'MIXED',
        body: {
          attachments: [
            {
              kind: 'TEXT',
              attachmentId: 'att_x',
              contentType: 'text/plain',
              byteSize: 10,
            },
          ],
        },
        committedAt: '2026-12-26T00:13:00.000Z',
      },
    }),
    null,
  );

  // 5. parseContextAttachment() without sha256 & with residual sha256
  const ctxAttClean = parseContextAttachment({
    attachmentId: 'att_ctx_1',
    fileName: 'doc.pdf',
    contentType: 'application/pdf',
    byteSize: 4096,
  });
  assert.deepEqual(ctxAttClean, {
    attachmentId: 'att_ctx_1',
    fileName: 'doc.pdf',
    contentType: 'application/pdf',
    byteSize: 4096,
  });

  const ctxAttLegacy = parseContextAttachment({
    attachmentId: 'att_ctx_2',
    fileName: null,
    contentType: 'image/jpeg',
    byteSize: 512,
    sha256: 'a'.repeat(64),
    expiresAt: '2026-12-29T00:00:00.000Z',
  });
  assert.deepEqual(ctxAttLegacy, {
    attachmentId: 'att_ctx_2',
    contentType: 'image/jpeg',
    byteSize: 512,
    expiresAt: '2026-12-29T00:00:00.000Z',
  });

  // 6. parseDeliveryContextResponse() with MIXED in contextMessages & quotedMessage, rejecting >5
  const parsedCtx = parseDeliveryContextResponse({
    deliveryId: 'del_ctx_mix',
    roomId: 'r_1',
    roomType: 'GROUP',
    roomName: '群',
    botId: 'bot_1',
    botDisplayName: 'Bot',
    triggerSenderId: 'u_1',
    triggerSenderDisplayName: 'Alice',
    triggerMessageSeq: '10',
    effectiveAfterSeq: '0',
    targetMemberEpoch: '1',
    promptTemplate: '{{currentMessage}}',
    contextMessages: [
      {
        messageId: 'm_8',
        seq: '8',
        senderId: 'u_1',
        senderType: 'HUMAN',
        senderDisplayName: 'Alice',
        kind: 'MIXED',
        body: {
          text: '上下文混排',
          attachments: [
            {
              kind: 'IMAGE',
              attachmentId: 'att_h1',
              fileName: 'h1.png',
              contentType: 'image/png',
              byteSize: 100,
            },
          ],
        },
        inReplyTo: null,
        committedAt: '2026-12-26T00:00:00.000Z',
      },
    ],
    quotedMessage: {
      messageId: 'm_9',
      seq: '9',
      senderId: 'u_2',
      senderType: 'HUMAN',
      senderDisplayName: 'Bob',
      kind: 'MIXED',
      body: {
        text: '   ',
        attachments: fiveAtts,
      },
      inReplyTo: null,
      committedAt: '2026-12-26T00:01:00.000Z',
    },
  });
  assert.equal(parsedCtx.contextMessages[0].kind, 'MIXED');
  assert.equal(parsedCtx.quotedMessage?.kind, 'MIXED');
  if (parsedCtx.quotedMessage?.kind === 'MIXED') {
    assert.equal(parsedCtx.quotedMessage.body.text, undefined);
    assert.equal(parsedCtx.quotedMessage.body.attachments.length, 5);
  }

  assert.throws(() =>
    parseDeliveryContextResponse({
      deliveryId: 'del_ctx_too_many',
      roomId: 'r_1',
      roomType: 'GROUP',
      roomName: '群',
      botId: 'bot_1',
      botDisplayName: 'Bot',
      triggerSenderId: 'u_1',
      triggerSenderDisplayName: 'Alice',
      triggerMessageSeq: '10',
      effectiveAfterSeq: '0',
      targetMemberEpoch: '1',
      promptTemplate: '{{currentMessage}}',
      contextMessages: [],
      quotedMessage: {
        messageId: 'm_bad',
        seq: '9',
        senderId: 'u_2',
        senderType: 'HUMAN',
        senderDisplayName: 'Bob',
        kind: 'MIXED',
        body: {
          attachments: [
            ...fiveAtts,
            {
              kind: 'FILE',
              attachmentId: 'att_6',
              contentType: 'application/octet-stream',
              byteSize: 1,
            },
          ],
        },
        inReplyTo: null,
        committedAt: '2026-12-26T00:01:00.000Z',
      },
    }),
  );
});

// ============================================================================
// #624 Test 3: HttpWsServerAdapter.downloadAttachment() cross-origin 302
// hardening: redirect:'manual', empty-header second hop, OSS 401/403 MUST NOT
// clear #accessToken, strict single-hop (second 302 rejected), relative
// Location support, and first-hop 401 still invalidating #accessToken.
// ============================================================================
test('#624 Test 3: downloadAttachment handles single-hop 302 with empty headers, preserves #accessToken on OSS 401/403, and rejects chained redirects', async () => {
  const home = makeTempHome('302-harden');
  let sessionLoginCount = 0;
  let lastHostAuthHeader: string | undefined;
  const ossReceivedHeaders: Array<IncomingMessage['headers']> = [];
  const relativeHopHeaders: Array<IncomingMessage['headers']> = [];

  // Cross-origin OSS server (separate port!)
  const ossServer = createServer((req: IncomingMessage, res: ServerResponse) => {
    ossReceivedHeaders.push({ ...req.headers });
    if (req.url === '/bucket/att_ok?sig=valid') {
      res.writeHead(200, {
        'Content-Type': 'image/png',
        'Content-Length': '12',
      });
      res.end(Buffer.from('OSS_PNG_DATA'));
      return;
    }
    if (req.url === '/bucket/att_oss_401?sig=expired') {
      res.writeHead(401, { 'Content-Type': 'application/xml' });
      res.end('<Error><Code>AccessDenied</Code></Error>');
      return;
    }
    if (req.url === '/bucket/att_oss_403?sig=bad') {
      res.writeHead(403, { 'Content-Type': 'application/xml' });
      res.end('<Error><Code>SignatureDoesNotMatch</Code></Error>');
      return;
    }
    if (req.url === '/bucket/att_double_hop') {
      res.writeHead(302, { Location: '/bucket/att_ok?sig=valid' });
      res.end();
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((r) => ossServer.listen(0, '127.0.0.1', r));
  const ossAddr = ossServer.address();
  const ossPort = typeof ossAddr === 'object' && ossAddr ? ossAddr.port : 0;

  // Protected Host API server
  const hostServer = createServer((req: IncomingMessage, res: ServerResponse) => {
    if (req.url === '/api/v2/host/session') {
      sessionLoginCount += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          hostId: 'h_302',
          accessToken: `tok_host_${sessionLoginCount}`,
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
          capabilities: { replyInlineMaxBytes: 65_536 },
        }),
      );
      return;
    }

    if (req.url === '/relative-oss/att_rel') {
      relativeHopHeaders.push({ ...req.headers });
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('RELATIVE_OK');
      return;
    }

    lastHostAuthHeader = req.headers.authorization;

    if (req.url === '/api/v2/host/deliveries/del_1/context?afterSeq=0') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(makeGroupContext({ deliveryId: 'del_1' })));
      return;
    }

    if (req.url === '/api/v2/host/deliveries/del_1/attachments/att_ok/content') {
      res.writeHead(302, {
        Location: `http://127.0.0.1:${ossPort}/bucket/att_ok?sig=valid`,
      });
      res.end();
      return;
    }

    if (req.url === '/api/v2/host/deliveries/del_1/attachments/att_rel/content') {
      res.writeHead(302, { Location: '/relative-oss/att_rel' });
      res.end();
      return;
    }

    if (req.url === '/api/v2/host/deliveries/del_1/attachments/att_oss_401/content') {
      res.writeHead(302, {
        Location: `http://127.0.0.1:${ossPort}/bucket/att_oss_401?sig=expired`,
      });
      res.end();
      return;
    }

    if (req.url === '/api/v2/host/deliveries/del_1/attachments/att_oss_403/content') {
      res.writeHead(302, {
        Location: `http://127.0.0.1:${ossPort}/bucket/att_oss_403?sig=bad`,
      });
      res.end();
      return;
    }

    if (req.url === '/api/v2/host/deliveries/del_1/attachments/att_double_hop/content') {
      res.writeHead(302, {
        Location: `http://127.0.0.1:${ossPort}/bucket/att_double_hop`,
      });
      res.end();
      return;
    }

    if (req.url === '/api/v2/host/deliveries/del_1/attachments/att_no_loc/content') {
      res.writeHead(302);
      res.end();
      return;
    }

    if (req.url === '/api/v2/host/deliveries/del_1/attachments/att_bad_proto/content') {
      res.writeHead(302, { Location: 'file:///etc/passwd' });
      res.end();
      return;
    }

    if (req.url === '/api/v2/host/deliveries/del_1/attachments/att_307/content') {
      res.writeHead(307, {
        Location: `http://127.0.0.1:${ossPort}/bucket/att_ok?sig=valid`,
      });
      res.end();
      return;
    }

    if (req.url === '/api/v2/host/deliveries/del_1/attachments/att_direct_200/content') {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('DIRECT_200_BODY');
      return;
    }

    if (req.url === '/api/v2/host/deliveries/del_1/attachments/att_host_401/content') {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 'UNAUTHORIZED', message: 'Host token expired' } }));
      return;
    }

    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((r) => hostServer.listen(0, '127.0.0.1', r));
  const hostAddr = hostServer.address();
  const hostPort = typeof hostAddr === 'object' && hostAddr ? hostAddr.port : 0;

  try {
    const adapter = new HttpWsServerAdapter({
      serverUrl: `http://127.0.0.1:${hostPort}`,
      hostId: 'h_302',
      hostSecret: 'hs_302',
    });

    // 1. Cross-origin 302 -> second hop uses empty headers (no Authorization / Cookie)
    const okPath = join(home, 'ok.png');
    await adapter.downloadAttachment('del_1', 'att_ok', okPath);
    assert.equal(readFileSync(okPath, 'utf8'), 'OSS_PNG_DATA');
    assert.equal(sessionLoginCount, 1);
    assert.equal(lastHostAuthHeader, 'Bearer tok_host_1');
    assert.equal(ossReceivedHeaders.length, 1);
    assert.equal(ossReceivedHeaders[0].authorization, undefined, 'Second hop MUST NOT carry Authorization');
    assert.equal(ossReceivedHeaders[0].cookie, undefined, 'Second hop MUST NOT carry Cookie');

    // 2. Relative Location resolves against serverUrl and STILL strips Authorization
    const relPath = join(home, 'rel.txt');
    await adapter.downloadAttachment('del_1', 'att_rel', relPath);
    assert.equal(readFileSync(relPath, 'utf8'), 'RELATIVE_OK');
    assert.equal(relativeHopHeaders.length, 1);
    assert.equal(relativeHopHeaders[0].authorization, undefined);

    // 3. OSS second-hop 401 and 403 MUST NOT clear #accessToken!
    await assert.rejects(
      () => adapter.downloadAttachment('del_1', 'att_oss_401', join(home, 'oss401.bin')),
      (err: unknown) => {
        assert.ok(err instanceof AttachmentDownloadError);
        assert.equal(err.status, 401);
        assert.equal(err.code, 'ATTACHMENT_DOWNLOAD_FAILED');
        assert.equal(isAttachmentUnavailableError(err), false);
        return true;
      },
    );
    await assert.rejects(
      () => adapter.downloadAttachment('del_1', 'att_oss_403', join(home, 'oss403.bin')),
      (err: unknown) => {
        assert.ok(err instanceof AttachmentDownloadError);
        assert.equal(err.status, 403);
        assert.equal(err.code, 'ATTACHMENT_DOWNLOAD_FAILED');
        assert.equal(isAttachmentUnavailableError(err), false);
        return true;
      },
    );

    // Subsequent Host API call MUST still reuse original tok_host_1 (no re-login!)
    const ctxAfterOssErrors = await adapter.fetchDeliveryContext('del_1', 0);
    assert.equal(ctxAfterOssErrors.deliveryId, 'del_1');
    assert.equal(sessionLoginCount, 1, 'OSS 401/403 MUST NEVER clear #accessToken or force re-login');
    assert.equal(lastHostAuthHeader, 'Bearer tok_host_1');

    // 4. Chained second-hop 302 MUST be rejected (strict single-hop)
    await assert.rejects(
      () => adapter.downloadAttachment('del_1', 'att_double_hop', join(home, 'hop2.bin')),
      /single-hop limit/i,
    );

    // 5. Missing Location, non-http(s) Location, and non-302 redirect (307) rejected
    await assert.rejects(
      () => adapter.downloadAttachment('del_1', 'att_no_loc', join(home, 'noloc.bin')),
      /Location/i,
    );
    await assert.rejects(
      () => adapter.downloadAttachment('del_1', 'att_bad_proto', join(home, 'badproto.bin')),
      /protocol/i,
    );
    await assert.rejects(
      () => adapter.downloadAttachment('del_1', 'att_307', join(home, 'r307.bin')),
      (err: unknown) => err instanceof AttachmentDownloadError && err.status === 307,
    );

    // 6. Backward-compatible first-hop direct 200 succeeds
    const directPath = join(home, 'direct.txt');
    await adapter.downloadAttachment('del_1', 'att_direct_200', directPath);
    assert.equal(readFileSync(directPath, 'utf8'), 'DIRECT_200_BODY');

    // 7. Host 401 refreshes immediately. If the single retry also fails, discard that token.
    await assert.rejects(
      () => adapter.downloadAttachment('del_1', 'att_host_401', join(home, 'host401.bin')),
      (err: unknown) => err instanceof AttachmentDownloadError && err.status === 401,
    );
    assert.equal(sessionLoginCount, 2);
    assert.equal(lastHostAuthHeader, 'Bearer tok_host_2');
    await adapter.fetchDeliveryContext('del_1', 0);
    assert.equal(sessionLoginCount, 3);
    assert.equal(lastHostAuthHeader, 'Bearer tok_host_3');
  } finally {
    await new Promise<void>((r) => hostServer.close(() => r()));
    await new Promise<void>((r) => ossServer.close(() => r()));
    rmSync(home, { recursive: true, force: true });
  }
});

// ============================================================================
// #624 Test 4: Per-attachment independent 60s timeout + 50 MiB byte guardrail
// (Content-Length oversize, chunked streaming oversize, lying Content-Length,
// exact boundary pass, and stalled download timeout).
// ============================================================================
test('#624 Test 4: Per-attachment 60s timeout and 50 MiB byte guardrails enforce limits deterministically', async () => {
  assert.equal(DEFAULT_ATTACHMENT_DOWNLOAD_TIMEOUT_MS, 60_000);
  assert.equal(DEFAULT_ATTACHMENT_MAX_BYTES, 50 * 1024 * 1024);

  const home = makeTempHome('guardrails');
  const openTimers: ReturnType<typeof setTimeout>[] = [];
  const openResponses: ServerResponse[] = [];

  const ossServer = createServer((req: IncomingMessage, res: ServerResponse) => {
    if (req.url === '/exact-1024') {
      const buf = Buffer.alloc(1024, 0x41);
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': '1024' });
      res.end(buf);
      return;
    }
    if (req.url === '/header-oversize') {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': '2048' });
      res.end(Buffer.alloc(2048, 0x42));
      return;
    }
    if (req.url === '/stream-oversize') {
      // Chunked response with NO Content-Length header exceeding 1024 bytes
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
      res.write(Buffer.alloc(600, 0x43));
      res.write(Buffer.alloc(600, 0x44));
      res.end();
      return;
    }
    if (req.url === '/lying-content-length') {
      // Raw response streaming > 1024 bytes without trusting declared small size (chunked fallback)
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
      res.write(Buffer.alloc(512, 0x45));
      res.write(Buffer.alloc(513, 0x46));
      res.end();
      return;
    }
    if (req.url === '/stalled-stream') {
      openResponses.push(res);
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
      res.write(Buffer.from('partial-before-stall'));
      // Hold open past test timeout
      const t = setTimeout(() => {
        if (!res.writableEnded) res.end();
      }, 5_000);
      t.unref?.();
      openTimers.push(t);
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((r) => ossServer.listen(0, '127.0.0.1', r));
  const ossAddr = ossServer.address();
  const ossPort = typeof ossAddr === 'object' && ossAddr ? ossAddr.port : 0;

  const hostServer = createServer((req: IncomingMessage, res: ServerResponse) => {
    if (req.url === '/api/v2/host/session') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          hostId: 'h_guard',
          accessToken: 'tok_guard',
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
          capabilities: { replyInlineMaxBytes: 65_536 },
        }),
      );
      return;
    }
    if (req.url === '/api/v2/host/deliveries/del_g/attachments/att_first_stall/content') {
      openResponses.push(res);
      const t = setTimeout(() => {
        if (!res.writableEnded) {
          res.writeHead(200);
          res.end();
        }
      }, 5_000);
      t.unref?.();
      openTimers.push(t);
      return;
    }
    const mapping: Record<string, string> = {
      '/api/v2/host/deliveries/del_g/attachments/att_exact/content': '/exact-1024',
      '/api/v2/host/deliveries/del_g/attachments/att_hdr_big/content': '/header-oversize',
      '/api/v2/host/deliveries/del_g/attachments/att_stream_big/content': '/stream-oversize',
      '/api/v2/host/deliveries/del_g/attachments/att_edge_big/content': '/lying-content-length',
      '/api/v2/host/deliveries/del_g/attachments/att_stall/content': '/stalled-stream',
    };
    const ossPath = mapping[req.url ?? ''];
    if (ossPath) {
      res.writeHead(302, { Location: `http://127.0.0.1:${ossPort}${ossPath}` });
      res.end();
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((r) => hostServer.listen(0, '127.0.0.1', r));
  const hostAddr = hostServer.address();
  const hostPort = typeof hostAddr === 'object' && hostAddr ? hostAddr.port : 0;

  try {
    const adapter = new HttpWsServerAdapter({
      serverUrl: `http://127.0.0.1:${hostPort}`,
      hostId: 'h_guard',
      hostSecret: 'hs_guard',
      attachmentDownloadTimeoutMs: 120,
      attachmentMaxBytes: 1024,
    });

    // 1. Exact boundary (1024 bytes) passes
    const exactPath = join(home, 'exact.bin');
    await adapter.downloadAttachment('del_g', 'att_exact', exactPath);
    assert.equal(readFileSync(exactPath).byteLength, 1024);

    // 2. Content-Length > limit immediately rejects & leaves no file
    const hdrPath = join(home, 'hdr-big.bin');
    await assert.rejects(
      () => adapter.downloadAttachment('del_g', 'att_hdr_big', hdrPath),
      (err: unknown) => err instanceof AttachmentDownloadError && err.status === 413,
    );
    assert.equal(existsSync(hdrPath), false);

    // 3. Chunked response without Content-Length > limit aborts mid-stream & cleans partial file
    const streamPath = join(home, 'stream-big.bin');
    await assert.rejects(
      () => adapter.downloadAttachment('del_g', 'att_stream_big', streamPath),
      (err: unknown) => err instanceof AttachmentDownloadError && err.status === 413,
    );
    assert.equal(existsSync(streamPath), false);

    // 4. Streaming 1025 bytes (1 byte over limit) rejects & cleans partial file
    const edgePath = join(home, 'edge-big.bin');
    await assert.rejects(
      () => adapter.downloadAttachment('del_g', 'att_edge_big', edgePath),
      (err: unknown) => err instanceof AttachmentDownloadError && err.status === 413,
    );
    assert.equal(existsSync(edgePath), false);

    // 5. Stalled first-hop AND stalled second-hop stream both trigger per-attachment timeout & clean partial file
    const firstStallPath = join(home, 'first-stall.bin');
    const firstStartedAt = Date.now();
    await assert.rejects(
      () => adapter.downloadAttachment('del_g', 'att_first_stall', firstStallPath),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        return err.name === 'TimeoutError' || err.name === 'AbortError';
      },
    );
    assert.ok(Date.now() - firstStartedAt < 2_000, 'First-hop timeout should abort promptly');
    assert.equal(existsSync(firstStallPath), false);

    const stallPath = join(home, 'stall.bin');
    const startedAt = Date.now();
    await assert.rejects(
      () => adapter.downloadAttachment('del_g', 'att_stall', stallPath),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        return err.name === 'TimeoutError' || err.name === 'AbortError';
      },
    );
    assert.ok(Date.now() - startedAt < 2_000, 'Second-hop stream timeout should abort promptly');
    assert.equal(existsSync(stallPath), false);

    // Subsequent normal download on the same adapter still succeeds (independent per-attachment timeout)
    const afterStallPath = join(home, 'after-stall.bin');
    await adapter.downloadAttachment('del_g', 'att_exact', afterStallPath);
    assert.equal(readFileSync(afterStallPath).byteLength, 1024);
  } finally {
    for (const t of openTimers) clearTimeout(t);
    for (const r of openResponses) {
      if (!r.writableEnded) r.destroy();
    }
    await new Promise<void>((r) => hostServer.close(() => r()));
    await new Promise<void>((r) => ossServer.close(() => r()));
    rmSync(home, { recursive: true, force: true });
  }
});

// ============================================================================
// #624 Test 5: Failure routing — any trigger attachment failure (410 / OSS 403
// / 413 oversize) fails run without calling OAR or advancing last_absorbed_seq
// and cleans temp files; quoted multi-attachment 410/404 degrades per-item
// while healthy quoted + trigger attachments complete normally.
// ============================================================================
test('#624 Test 5: Failure routing fails run on any trigger attachment error and degrades per-item 410/404 in multi-attachment quoted messages', async t => {
  const home = makeTempHome('routing');
  try {
    const store = new HostStateStore(join(home, 'host.sqlite'));
    const server = new InMemoryServerAdapter('h_624_route');
    const runtime = scriptedOar({ server });

    const observedDownloadPaths: string[] = [];
    const origDownload = server.downloadAttachment.bind(server);
    server.downloadAttachment = async (deliveryId, attachmentId, destPath) => {
      observedDownloadPaths.push(destPath);
      return origDownload(deliveryId, attachmentId, destPath);
    };

    t.after(() => runtime.dispose());
    const host = new HostRuntime({
      hostId: 'h_624_route',
      aichatHome: home,
      server,
      runtime,
      store,
      ackRetryDelayMs: 10,
      outboxPollIntervalMs: 50,
    });
    await host.start();
    await host.waitForIdle();

    const groupScope: TriggerScope = { kind: 'group', groupId: 'r_grp_route', topicId: null };
    const roomKey = 'group:r_grp_route:main';

    // Seed warm session at watermark seq = 50
    store.upsertSession({
      botId: 'bot_route',
      roomKey,
      contextGeneration: '1',
      memberEpoch: 1,
      frameworkId: 'claude',
      nativeSessionId: 'sess_route_1',
      cwd: join(home, 'workspaces', 'bot_route', 'group', 'r_grp_route', 'main'),
      lastModelId: 'claude-sonnet-4-5',
      lastReasoningEffort: 'medium',
      lastAbsorbedSeq: 50,
    });

    // Case A: Quoted multi-attachment MIXED has 4 items: healthy IMAGE, 410 IMAGE, 404 FILE, healthy FILE.
    //         Trigger MIXED has text + healthy IMAGE + healthy FILE.
    //         -> Per-item degradation ONLY for 410/404; remaining healthy items fed to OAR -> COMPLETED!
    const quotedPartial: ContextMessage = {
      messageId: 'm_55',
      seq: '55',
      senderId: 'u_bob',
      senderType: 'HUMAN',
      senderDisplayName: 'Bob',
      kind: 'MIXED',
      body: {
        text: '部分过期的引用消息',
        attachments: [
          {
            kind: 'IMAGE',
            attachmentId: 'att_q_ok_img',
            fileName: 'q1.png',
            contentType: 'image/png',
            byteSize: 10,
          },
          {
            kind: 'IMAGE',
            attachmentId: 'att_q_410_img',
            fileName: 'expired.png',
            contentType: 'image/png',
            byteSize: 10,
          },
          {
            kind: 'FILE',
            attachmentId: 'att_q_404_file',
            fileName: 'gone.pdf',
            contentType: 'application/pdf',
            byteSize: 20,
          },
          {
            kind: 'FILE',
            attachmentId: 'att_q_ok_file',
            fileName: 'valid.csv',
            contentType: 'text/csv',
            byteSize: 30,
          },
        ],
      },
      inReplyTo: null,
      committedAt: '2026-12-26T00:10:00.000Z',
    };

    server.setDeliveryContext(
      'del_partial_degrade',
      makeGroupContext({
        deliveryId: 'del_partial_degrade',
        roomId: 'r_grp_route',
        quotedMessage: quotedPartial,
      }),
    );
    server.setAttachment('del_partial_degrade', 'att_q_ok_img', Buffer.from('Q1'));
    server.setAttachmentError('del_partial_degrade', 'att_q_410_img', 410);
    server.setAttachmentError('del_partial_degrade', 'att_q_404_file', 404);
    server.setAttachment('del_partial_degrade', 'att_q_ok_file', Buffer.from('a,b\n1,2'));
    server.setAttachment('del_partial_degrade', 'att_c_ok_img', Buffer.from('C1'));
    server.setAttachment('del_partial_degrade', 'att_c_ok_file', Buffer.from('log-line'));

    server.emitTrigger(
      makeTriggerBase({
        deliveryId: 'del_partial_degrade',
        botId: 'bot_route',
        scope: groupScope,
        message: {
          messageId: 'm_60',
          seq: '60',
          senderId: 'u_alice',
          senderType: 'HUMAN',
          kind: 'MIXED',
          body: {
            text: '请看健康附件',
            attachments: [
              {
                kind: 'IMAGE',
                attachmentId: 'att_c_ok_img',
                fileName: 'c1.png',
                contentType: 'image/png',
                byteSize: 12,
              },
              {
                kind: 'FILE',
                attachmentId: 'att_c_ok_file',
                fileName: 'c2.log',
                contentType: 'text/plain',
                byteSize: 15,
              },
            ],
          },
          inReplyTo: 'm_55',
          committedAt: '2026-12-26T00:11:00.000Z',
        },
      }),
    );
    await host.waitForIdle();

    assert.equal(store.getDelivery('del_partial_degrade')?.state, 'COMPLETED');
    assert.equal(store.getSession('bot_route', roomKey, '1', 1)?.lastAbsorbedSeq, 60);
    assert.equal(runtime.calls.length, 1);

    const call1 = runtime.calls[0].cmd;
    assert.equal(call1.attachments?.length, 2, 'Only 2 healthy images should enter OAR attachments');
    assert.ok(call1.prompt.includes('部分过期的引用消息'));
    assert.ok(call1.prompt.includes('[图1: 引用图片 q1.png]'));
    assert.ok(call1.prompt.includes('[引用图片: expired.png (附件已过期/不可用)]'));
    assert.ok(call1.prompt.includes('[引用文件: gone.pdf (附件已过期/不可用)]'));
    assert.ok(call1.prompt.includes('[引用文件: valid.csv, 本地路径: '));
    assert.ok(call1.prompt.includes('[图2: 当前消息图片 c1.png]'));
    assert.ok(call1.prompt.includes('[文件: c2.log, 本地路径: '));

    // Case B: Trigger multi-attachment failures (410, OSS 403, 413 oversize) ->
    //         Each MUST fail the run, never invoke OAR, never advance watermark, and clean temp dir!
    const triggerFailureCases: Array<{
      deliveryId: string;
      seq: string;
      error: number | Error;
    }> = [
      { deliveryId: 'del_trig_fail_410', seq: '61', error: 410 },
      {
        deliveryId: 'del_trig_fail_oss403',
        seq: '62',
        error: new AttachmentDownloadError(
          403,
          'ATTACHMENT_DOWNLOAD_FAILED',
          'Attachment storage download failed (HTTP 403)',
        ),
      },
      {
        deliveryId: 'del_trig_fail_413',
        seq: '63',
        error: new AttachmentDownloadError(
          413,
          'ATTACHMENT_DOWNLOAD_FAILED',
          'Attachment exceeds maximum allowed size',
        ),
      },
    ];

    for (const tc of triggerFailureCases) {
      observedDownloadPaths.length = 0;
      server.setDeliveryContext(
        tc.deliveryId,
        makeGroupContext({
          deliveryId: tc.deliveryId,
          roomId: 'r_grp_route',
          quotedMessage: {
            messageId: `mq_${tc.seq}`,
            seq: tc.seq,
            senderId: 'u_bob',
            senderType: 'HUMAN',
            senderDisplayName: 'Bob',
            kind: 'IMAGE',
            body: {
              attachmentId: 'att_q_downloaded',
              fileName: 'q.png',
              contentType: 'image/png',
              byteSize: 8,
            },
            inReplyTo: null,
            committedAt: '2026-12-26T00:12:00.000Z',
          },
        }),
      );
      server.setAttachment(tc.deliveryId, 'att_q_downloaded', Buffer.from('QUOTED_OK'));
      server.setAttachment(tc.deliveryId, 'att_t_first_ok', Buffer.from('TRIG_1_OK'));
      server.setAttachmentError(tc.deliveryId, 'att_t_second_fail', tc.error);
      server.setAttachment(tc.deliveryId, 'att_t_third_ok', Buffer.from('TRIG_3_OK'));

      server.emitTrigger(
        makeTriggerBase({
          deliveryId: tc.deliveryId,
          botId: 'bot_route',
          scope: groupScope,
          message: {
            messageId: `m_${tc.seq}`,
            seq: tc.seq,
            senderId: 'u_alice',
            senderType: 'HUMAN',
            kind: 'MIXED',
            body: {
              text: '触发附件含失败项',
              attachments: [
                {
                  kind: 'IMAGE',
                  attachmentId: 'att_t_first_ok',
                  fileName: 't1.png',
                  contentType: 'image/png',
                  byteSize: 9,
                },
                {
                  kind: 'FILE',
                  attachmentId: 'att_t_second_fail',
                  fileName: 't2.bin',
                  contentType: 'application/octet-stream',
                  byteSize: 10,
                },
                {
                  kind: 'IMAGE',
                  attachmentId: 'att_t_third_ok',
                  fileName: 't3.png',
                  contentType: 'image/png',
                  byteSize: 11,
                },
              ],
            },
            committedAt: '2026-12-26T00:13:00.000Z',
          },
        }),
      );
      await host.waitForIdle();

      const rec = store.getDelivery(tc.deliveryId)!;
      assert.equal(rec.state, 'FAILED', `${tc.deliveryId} must fail`);
      assert.equal(rec.failureCode, 'RUNTIME_FAILED');
      assert.equal(runtime.calls.length, 1, `OAR must not be called for ${tc.deliveryId}`);
      assert.equal(
        store.getSession('bot_route', roomKey, '1', 1)?.lastAbsorbedSeq,
        60,
        `Watermark must stay 60 after ${tc.deliveryId}`,
      );
      // Already-downloaded temp dir MUST be cleaned up in finally!
      assert.ok(observedDownloadPaths.length >= 2);
      const tempDir = dirname(observedDownloadPaths[0]);
      assert.equal(
        existsSync(tempDir),
        false,
        `Temp dir ${tempDir} must be cleaned up after trigger attachment failure`,
      );
    }

    // Case C: Unexpected non-404/410 error on quoted attachment (e.g. OSS 403) MUST NOT silently degrade
    observedDownloadPaths.length = 0;
    server.setDeliveryContext(
      'del_quoted_oss403',
      makeGroupContext({
        deliveryId: 'del_quoted_oss403',
        roomId: 'r_grp_route',
        quotedMessage: {
          messageId: 'mq_64',
          seq: '64',
          senderId: 'u_bob',
          senderType: 'HUMAN',
          senderDisplayName: 'Bob',
          kind: 'IMAGE',
          body: {
            attachmentId: 'att_q_oss403',
            fileName: 'q403.png',
            contentType: 'image/png',
            byteSize: 10,
          },
          inReplyTo: null,
          committedAt: '2026-12-26T00:14:00.000Z',
        },
      }),
    );
    server.setAttachmentError(
      'del_quoted_oss403',
      'att_q_oss403',
      new AttachmentDownloadError(403, 'ATTACHMENT_DOWNLOAD_FAILED', 'OSS 403'),
    );
    server.emitTrigger(
      makeTriggerBase({
        deliveryId: 'del_quoted_oss403',
        botId: 'bot_route',
        scope: groupScope,
        message: {
          messageId: 'm_64',
          seq: '64',
          senderId: 'u_alice',
          senderType: 'HUMAN',
          kind: 'TEXT',
          body: { text: '引用 OSS 403 应失败' },
          inReplyTo: 'mq_64',
          committedAt: '2026-12-26T00:14:10.000Z',
        },
      }),
    );
    await host.waitForIdle();

    assert.equal(store.getDelivery('del_quoted_oss403')?.state, 'FAILED');
    assert.equal(runtime.calls.length, 1);
    assert.equal(store.getSession('bot_route', roomKey, '1', 1)?.lastAbsorbedSeq, 60);
    if (observedDownloadPaths.length > 0) {
      assert.equal(existsSync(dirname(observedDownloadPaths[0])), false);
    }

    await host.stop();
    store.close();
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('#633 context and trigger share positive byte sizes and MIXED body normalization', () => {
  const message = {
    messageId: 'm', seq: '1', senderId: 'u', senderType: 'HUMAN', committedAt: 'now', kind: 'MIXED',
  };
  const trigger = {
    deliveryId: 'd', botId: 'b', ownerAccountId: 'u', roomId: 'r', scope: { kind: 'group', groupId: 'r' },
    contextGeneration: '1', connectionEpoch: 'ep', handoverDeadline: 'later', triggerUserId: 'u',
  };
  const context = {
    ...trigger, roomType: 'GROUP', botDisplayName: 'Bot', triggerSenderId: 'u', triggerSenderDisplayName: 'User',
    triggerMessageSeq: '1', effectiveAfterSeq: '0', targetMemberEpoch: '1', promptTemplate: '{{currentMessage}}',
  };
  for (const byteSize of [-1, 0, 0.5, 1]) {
    const file = { kind: 'FILE', attachmentId: 'a', contentType: 'text/plain', byteSize, sha256: 'old' };
    const msg = { ...message, body: { text: '  ', attachments: [file] } };
    const parsed = parseTrigger({ ...trigger, message: msg });
    const parse = () => parseDeliveryContextResponse({ ...context, contextMessages: [msg] });
    if (byteSize === 1) {
      assert.deepEqual(parsed?.message.body, parse().contextMessages[0].body);
      assert.deepEqual(parsed?.message.body, { attachments: [{ kind: 'FILE', attachmentId: 'a', contentType: 'text/plain', byteSize }] });
    } else {
      assert.equal(parsed, null);
      assert.throws(parse, /attachment fields/);
      assert.throws(() => parseContextAttachment(file), /attachment fields/);
    }
  }
});
