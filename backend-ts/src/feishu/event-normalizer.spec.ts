import { describe, expect, it } from 'vitest';
import { feishuCreateTimeMs, inboundFileItems, isInboundAttachmentOnly, normalizeFeishuEvent } from './event-normalizer.js';

describe('normalizeFeishuEvent', () => {
  it('parses p2p text message with sender ids', () => {
    const event = normalizeFeishuEvent({
      schema: '2.0',
      header: { event_id: 'evt1', event_type: 'im.message.receive_v1', app_id: 'cli_app', token: 't' },
      event: {
        sender: { sender_id: { open_id: 'ou_user', union_id: 'on_user', user_id: 'u1' }, sender_type: 'user' },
        message: {
          message_id: 'om_1', chat_id: 'oc_p2p', chat_type: 'p2p', message_type: 'text',
          content: '{"text":"hello"}', create_time: '1',
        },
      },
    });
    expect(event).not.toBeNull();
    expect(event!.chatType).toBe('p2p');
    expect(event!.senderId).toBe('ou_user');
    expect(event!.senderUnionId).toBe('on_user');
    expect(event!.messageId).toBe('om_1');
    expect(event!.text).toBe('hello');
    expect(event!.messageType).toBe('text');
    expect(event!.isBotMentioned).toBe(false);
  });

  it('extracts sticker file_key and leaves text empty for placeholder generation', () => {
    const event = normalizeFeishuEvent({
      header: { event_id: 'evt2', event_type: 'im.message.receive_v1', app_id: 'cli_app' },
      event: {
        sender: { sender_id: { open_id: 'ou_user', union_id: 'on_user' }, sender_type: 'user' },
        message: {
          message_id: 'om_sticker', chat_id: 'oc_p2p', chat_type: 'p2p', message_type: 'sticker',
          content: '{"file_key":"v3_0013m_abc"}', create_time: '2',
        },
      },
    });
    expect(event).not.toBeNull();
    expect(event!.messageType).toBe('sticker');
    expect(event!.fileKey).toBe('v3_0013m_abc');
    expect(event!.text).toBe('');
  });

  it('detects bot mention by mention key matching header app_id', () => {
    const event = normalizeFeishuEvent({
      header: { app_id: 'cli_mybot' },
      event: {
        sender: { sender_id: { open_id: 'ou_user', union_id: 'on_user' } },
        message: {
          message_id: 'om_g1', chat_id: 'oc_group', chat_type: 'group', message_type: 'text',
          content: '{"text":"@_user_1 hi"}',
          mentions: [{ key: 'cli_mybot', id: { open_id: 'ou_bot', union_id: 'on_bot', user_id: '' }, name: '机器人' }],
        },
      },
    });
    expect(event!.isBotMentioned).toBe(true);
    expect(event!.mentions).toContain('ou_bot');
  });

  it('detects bot mention by mentioned_type even when key is not app_id', () => {
    const event = normalizeFeishuEvent({
      header: { app_id: 'cli_mybot' },
      event: {
        sender: { sender_id: { open_id: 'ou_user', union_id: 'on_user' } },
        message: {
          message_id: 'om_g_type', chat_id: 'oc_group', chat_type: 'group', message_type: 'text',
          content: '{"text":"@机器人 hi"}',
          mentions: [{ key: 'ou_bot', id: { open_id: 'ou_bot' }, mentioned_type: 'bot', name: '机器人' }],
        },
      },
    });
    expect(event!.isBotMentioned).toBe(true);
  });

  it('detects bot mention by mentioned_type app when botOpenId is unknown (fallback)', () => {
    // botOpenId 获取失败/连接初期竞态时无法精确比对，保留"宁可误触发"兜底避免漏判。
    const event = normalizeFeishuEvent({
      header: { app_id: 'cli_mybot' },
      event: {
        sender: { sender_id: { open_id: 'ou_user', union_id: 'on_user' } },
        message: {
          message_id: 'om_g_app', chat_id: 'oc_group', chat_type: 'group', message_type: 'text',
          content: '{"text":"@_user_1 你是谁"}',
          mentions: [{ key: '@_user_1', id: { union_id: 'on_bot' }, mentioned_type: 'app', name: 'Eter' }],
        },
      },
    });
    expect(event!.isBotMentioned).toBe(true);
  });

  it('does not treat mention of another bot with open_id identity as own bot mention', () => {
    // 线上实测：@机器人 的 mention id 即该机器人应用的 open_id。botOpenId 已知而未匹配
    // 说明 @ 的是群里其他机器人，不得触发（此前该场景被 mentioned_type=app 兜底误判为命中）。
    const event = normalizeFeishuEvent({
      header: { app_id: 'cli_mybot' },
      event: {
        sender: { sender_id: { open_id: 'ou_user', union_id: 'on_user' } },
        message: {
          message_id: 'om_g_other_bot', chat_id: 'oc_group', chat_type: 'group', message_type: 'text',
          content: '{"text":"@_user_1 看看这个异常"}',
          mentions: [{ key: '@_user_1', id: { open_id: 'ou_xxljob_bot', union_id: 'on_xxljob' }, mentioned_type: 'app', name: 'XXLJOB' }],
        },
      },
    }, 'ou_my_bot');
    expect(event!.isBotMentioned).toBe(false);
  });

  it('does not treat mention of another bot without mentioned_type as own bot mention', () => {
    const event = normalizeFeishuEvent({
      header: { app_id: 'cli_mybot' },
      event: {
        sender: { sender_id: { open_id: 'ou_user', union_id: 'on_user' } },
        message: {
          message_id: 'om_g_other_bot_v2', chat_id: 'oc_group', chat_type: 'group', message_type: 'text',
          content: '{"text":"@_user_1 hi"}',
          mentions: [{ key: '@_user_1', id: { open_id: 'ou_other_bot' }, name: '其他机器人' }],
        },
      },
    }, 'ou_my_bot');
    expect(event!.isBotMentioned).toBe(false);
  });

  it('detects own bot mention when message mentions other bots too', () => {
    // 真实事件形态：@XXLJOB @Aier-dev ...，其中 Aier-dev 的 mention id 即 botOpenId。
    const event = normalizeFeishuEvent({
      header: { app_id: 'cli_mybot' },
      event: {
        sender: { sender_id: { open_id: 'ou_user', union_id: 'on_user' } },
        message: {
          message_id: 'om_g_multi', chat_id: 'oc_group', chat_type: 'group', message_type: 'text',
          content: '{"text":"@_user_1 @_user_2 你能看见我引用的消息吗？"}',
          mentions: [
            { key: '@_user_1', id: { open_id: 'ou_xxljob_bot' }, mentioned_type: 'app', name: 'XXLJOB' },
            { key: '@_user_2', id: { open_id: 'ou_my_bot' }, mentioned_type: 'app', name: 'Aier-dev' },
          ],
        },
      },
    }, 'ou_my_bot');
    expect(event!.isBotMentioned).toBe(true);
  });
  it('does not treat mention of another app with cli_ key as own bot mention', () => {
    const event = normalizeFeishuEvent({
      header: { app_id: 'cli_mybot' },
      event: {
        sender: { sender_id: { open_id: 'ou_user', union_id: 'on_user' } },
        message: {
          message_id: 'om_g_app2', chat_id: 'oc_group', chat_type: 'group', message_type: 'text',
          content: '{"text":"@其他机器人 hi"}',
          mentions: [{ key: 'cli_otherbot', id: { open_id: 'ou_bot2' }, mentioned_type: 'app', name: '其他机器人' }],
        },
      },
    }, 'ou_my_bot');
    expect(event!.isBotMentioned).toBe(false);
  });

  it('replaces mention placeholders with real names in text', () => {
    const event = normalizeFeishuEvent({
      header: { app_id: 'cli_mybot' },
      event: {
        sender: { sender_id: { open_id: 'ou_user', union_id: 'on_user' } },
        message: {
          message_id: 'om_mention_name', chat_id: 'oc_group', chat_type: 'group', message_type: 'text',
          content: '{"text":"@_user_1我是谁? @_user_2 看看"}',
          mentions: [
            { key: '@_user_1', id: { open_id: 'ou_bot' }, mentioned_type: 'app', name: 'Eter' },
            { key: '@_user_2', id: { open_id: 'ou_zs' }, mentioned_type: 'user', name: '张三' },
          ],
        },
      },
    });
    expect(event!.text).toBe('@Eter我是谁? @张三 看看');
  });

  it('replaces @_user_10 before @_user_1 so the longer placeholder keeps its own name', () => {
    const event = normalizeFeishuEvent({
      header: { app_id: 'cli_mybot' },
      event: {
        sender: { sender_id: { open_id: 'ou_user', union_id: 'on_user' } },
        message: {
          message_id: 'om_mention_10', chat_id: 'oc_group', chat_type: 'group', message_type: 'text',
          content: '{"text":"@_user_1 @_user_10 @_user_2"}',
          mentions: [
            { key: '@_user_1', id: { open_id: 'ou_1' }, name: '甲' },
            { key: '@_user_10', id: { open_id: 'ou_10' }, name: '癸' },
            { key: '@_user_2', id: { open_id: 'ou_2' }, name: '乙' },
          ],
        },
      },
    });
    expect(event!.text).toBe('@甲 @癸 @乙');
  });

  it('replaces a mention when the following digits are not another mention key', () => {
    const onlyShort = normalizeFeishuEvent({
      header: { app_id: 'cli_mybot' },
      event: {
        sender: { sender_id: { open_id: 'ou_user', union_id: 'on_user' } },
        message: {
          message_id: 'om_m3', chat_id: 'oc_group', chat_type: 'group', message_type: 'text',
          content: '{"text":"@_user_13月报表"}',
          mentions: [{ key: '@_user_1', id: { open_id: 'ou_1' }, name: '甲' }],
        },
      },
    });
    expect(onlyShort!.text).toBe('@甲3月报表');

    const longest = normalizeFeishuEvent({
      header: { app_id: 'cli_mybot' },
      event: {
        sender: { sender_id: { open_id: 'ou_user', union_id: 'on_user' } },
        message: {
          message_id: 'om_m101', chat_id: 'oc_group', chat_type: 'group', message_type: 'text',
          content: '{"text":"@_user_101号文件"}',
          mentions: [
            { key: '@_user_1', id: { open_id: 'ou_1' }, name: '甲' },
            { key: '@_user_10', id: { open_id: 'ou_10' }, name: '癸' },
          ],
        },
      },
    });
    expect(longest!.text).toBe('@癸1号文件');
  });

  it('keeps text unchanged when mentions carry no usable name', () => {
    const event = normalizeFeishuEvent({
      header: { app_id: 'cli_mybot' },
      event: {
        sender: { sender_id: { open_id: 'ou_user', union_id: 'on_user' } },
        message: {
          message_id: 'om_mention_noop', chat_id: 'oc_group', chat_type: 'group', message_type: 'text',
          content: '{"text":"@_user_1 hi"}',
          mentions: [{ key: '@_user_1', id: { open_id: 'ou_x' } }],
        },
      },
    });
    expect(event!.text).toBe('@_user_1 hi');
  });

  it('does not treat mention of another user as bot mention', () => {
    const event = normalizeFeishuEvent({
      header: { app_id: 'cli_mybot' },
      event: {
        sender: { sender_id: { open_id: 'ou_user', union_id: 'on_user' } },
        message: {
          message_id: 'om_g2', chat_id: 'oc_group', chat_type: 'group', message_type: 'text',
          content: '{"text":"@张三 hi"}',
          mentions: [{ key: 'ou_zhangsan', id: { open_id: 'ou_zhangsan', union_id: 'on_zs' }, name: '张三' }],
        },
      },
    });
    expect(event!.isBotMentioned).toBe(false);
  });

  it('treats cli_-prefixed mention key as bot mention even without header app id', () => {
    const event = normalizeFeishuEvent({
      event: {
        sender: { sender_id: { open_id: 'ou_user', union_id: 'on_user' } },
        message: {
          message_id: 'om_g3', chat_type: 'group', message_type: 'text',
          content: '{"text":"hi"}',
          mentions: [{ key: 'cli_otherbot', id: { open_id: 'ou_bot2' }, name: 'B' }],
        },
      },
    });
    expect(event!.isBotMentioned).toBe(true);
  });

  it('does not treat @all mention as bot mention', () => {
    const event = normalizeFeishuEvent({
      header: { app_id: 'cli_mybot' },
      event: {
        sender: { sender_id: { open_id: 'ou_user', union_id: 'on_user' } },
        message: {
          message_id: 'om_g4', chat_type: 'group', message_type: 'text',
          content: '{"text":"@_all 大家好"}',
          mentions: [{ key: 'ou_all', id: { open_id: 'ou_all', union_id: 'on_all' }, name: '所有人' }],
        },
      },
    });
    expect(event!.isBotMentioned).toBe(false);
  });

  it('does not treat mention of another bot (cli_ key) as own bot mention when app_id present', () => {
    const event = normalizeFeishuEvent({
      header: { app_id: 'cli_mybot' },
      event: {
        sender: { sender_id: { open_id: 'ou_user', union_id: 'on_user' } },
        message: {
          message_id: 'om_g6', chat_type: 'group', message_type: 'text',
          content: '{"text":"@另一个机器人 hi"}',
          mentions: [{ key: 'cli_otherbot', id: { open_id: 'ou_bot2' }, name: '另一个机器人' }],
        },
      },
    });
    expect(event!.isBotMentioned).toBe(false);
  });

  it('does not treat a user mention without union_id as bot mention', () => {
    const event = normalizeFeishuEvent({
      header: { app_id: 'cli_mybot' },
      event: {
        sender: { sender_id: { open_id: 'ou_user', union_id: 'on_user' } },
        message: {
          message_id: 'om_g5', chat_type: 'group', message_type: 'text',
          content: '{"text":"@老王 hi"}',
          mentions: [{ key: 'ou_laowang', id: { open_id: 'ou_laowang' }, name: '老王' }],
        },
      },
    });
    expect(event!.isBotMentioned).toBe(false);
  });

  it('extracts parent_id and root_id for reply messages', () => {
    const event = normalizeFeishuEvent({
      header: { app_id: 'cli_app' },
      event: {
        sender: { sender_id: { open_id: 'ou_user', union_id: 'on_user' } },
        message: {
          message_id: 'om_reply', parent_id: 'om_parent', root_id: 'om_root', chat_id: 'oc_group', chat_type: 'group', message_type: 'text',
          content: '{"text":"@_user_1 看看"}',
          mentions: [{ key: '@_user_1', id: { open_id: 'ou_bot' }, name: 'Eter' }],
        },
      },
    });
    expect(event!.parentId).toBe('om_parent');
    expect(event!.rootId).toBe('om_root');
    expect(event!.text).toBe('@Eter 看看');
  });

  it('extracts thread_id for topic messages', () => {
    const event = normalizeFeishuEvent({
      header: { app_id: 'cli_app' },
      event: {
        sender: { sender_id: { open_id: 'ou_user', union_id: 'on_user' } },
        message: {
          message_id: 'om_reply', parent_id: 'om_root', root_id: 'om_root', thread_id: 'omt_abc123',
          chat_id: 'oc_group', chat_type: 'group', message_type: 'text',
          content: '{"text":"继续这个话题"}',
        },
      },
    });
    expect(event!.threadId).toBe('omt_abc123');
    expect(event!.parentId).toBe('om_root');
    expect(event!.rootId).toBe('om_root');
  });

  it('threadId is null for non-topic messages', () => {
    const event = normalizeFeishuEvent({
      header: { app_id: 'cli_app' },
      event: {
        sender: { sender_id: { open_id: 'ou_user' } },
        message: {
          message_id: 'om_msg', chat_id: 'oc_group', chat_type: 'group', message_type: 'text',
          content: '{"text":"hello"}',
        },
      },
    });
    expect(event!.threadId).toBeNull();
  });

  it('parses image message media keys', () => {
    const event = normalizeFeishuEvent({
      header: { app_id: 'cli_mybot' },
      event: {
        sender: { sender_id: { open_id: 'ou_user', union_id: 'on_user' } },
        message: {
          message_id: 'om_img', chat_type: 'p2p', message_type: 'image',
          content: '{"image_key":"img_abc"}',
        },
      },
    });
    expect(event!.messageType).toBe('image');
    expect(event!.imageKey).toBe('img_abc');
    expect(event!.text).toBe('');
  });

  it('parses file message media keys', () => {
    const event = normalizeFeishuEvent({
      header: { app_id: 'cli_mybot' },
      event: {
        sender: { sender_id: { open_id: 'ou_user', union_id: 'on_user' } },
        message: {
          message_id: 'om_file', chat_type: 'p2p', message_type: 'file',
          content: '{"file_key":"file_xyz","file_name":"report.pdf"}',
        },
      },
    });
    expect(event!.messageType).toBe('file');
    expect(event!.fileKey).toBe('file_xyz');
    expect(event!.fileName).toBe('report.pdf');
    expect(inboundFileItems(event!)).toEqual([{ fileKey: 'file_xyz', fileName: 'report.pdf' }]);
    expect(isInboundAttachmentOnly(event!)).toBe(true);
  });

  it('parses post rich text message with embedded images (图片+文字)', () => {
    // 飞书发送图片+文字时消息类型是 post（富文本），图片以内嵌 img 元素存在。
    const event = normalizeFeishuEvent({
      header: { app_id: 'cli_mybot' },
      event: {
        sender: { sender_id: { open_id: 'ou_user', union_id: 'on_user' } },
        message: {
          message_id: 'om_post', chat_type: 'p2p', message_type: 'post',
          content: JSON.stringify({
            title: '',
            content: [
              [{ tag: 'text', text: '这个图片的内容是什么?' }, { tag: 'img', image_key: 'img_a' }],
              [{ tag: 'img', image_key: 'img_b' }],
            ],
          }),
        },
      },
    });
    expect(event!.messageType).toBe('post');
    expect(event!.imageKey).toBe('img_a');
    expect(event!.imageKeys).toEqual(['img_a', 'img_b']);
  });

  it('post message without images has no image keys', () => {
    const event = normalizeFeishuEvent({
      header: { app_id: 'cli_mybot' },
      event: {
        sender: { sender_id: { open_id: 'ou_user', union_id: 'on_user' } },
        message: {
          message_id: 'om_post_text', chat_type: 'p2p', message_type: 'post',
          content: '{"title":"","content":[[{"tag":"text","text":"纯文字"}]]}',
        },
      },
    });
    expect(event!.imageKey).toBeNull();
    expect(event!.imageKeys).toBeUndefined();
  });

  it('parses post multi-file message (一次发多个文件) into postFiles and placeholders', () => {
    const event = normalizeFeishuEvent({
      header: { app_id: 'cli_mybot' },
      event: {
        sender: { sender_id: { open_id: 'ou_user', union_id: 'on_user' } },
        message: {
          message_id: 'om_files', chat_type: 'p2p', message_type: 'post',
          content: JSON.stringify({
            title: '', content: [[]], content_v2: [[]],
            files: [
              { file_key: 'file_v3_a', file_name: 'a.pptx', is_folder: false },
              { file_key: 'file_v3_b', file_name: 'b.pptx', is_folder: false },
            ],
          }),
        },
      },
    });
    expect(event!.postFiles).toEqual([
      { fileKey: 'file_v3_a', fileName: 'a.pptx' },
      { fileKey: 'file_v3_b', fileName: 'b.pptx' },
    ]);
    expect(event!.text).toBe('[文件:a.pptx msg=om_files file_key=file_v3_a]\n[文件:b.pptx msg=om_files file_key=file_v3_b]');
    expect(inboundFileItems(event!)).toEqual(event!.postFiles);
    expect(isInboundAttachmentOnly(event!)).toBe(true);
  });

  it('treats post with body text and files as a trigger message (not attachment-only)', () => {
    const event = normalizeFeishuEvent({
      header: { app_id: 'cli_mybot' },
      event: {
        sender: { sender_id: { open_id: 'ou_user', union_id: 'on_user' } },
        message: {
          message_id: 'om_files_text', chat_type: 'p2p', message_type: 'post',
          content: JSON.stringify({
            title: '', content: [[{ tag: 'text', text: '看看这两个文件' }]],
            files: [{ file_key: 'file_v3_a', file_name: 'a.pptx', is_folder: false }],
          }),
        },
      },
    });
    expect(event!.text).toBe('看看这两个文件\n[文件:a.pptx msg=om_files_text file_key=file_v3_a]');
    expect(isInboundAttachmentOnly(event!)).toBe(false);
  });

  it('inboundFileItems covers single file message and yields empty for text', () => {
    const fileEvent = normalizeFeishuEvent({
      header: { app_id: 'cli_mybot' },
      event: {
        sender: { sender_id: { open_id: 'ou_user', union_id: 'on_user' } },
        message: {
          message_id: 'om_file', chat_type: 'p2p', message_type: 'file',
          content: '{"file_key":"file_xyz","file_name":"report.pdf"}',
        },
      },
    });
    expect(inboundFileItems(fileEvent!)).toEqual([{ fileKey: 'file_xyz', fileName: 'report.pdf' }]);
    expect(inboundFileItems({ messageType: 'text', fileKey: null, fileName: null, postFiles: null })).toEqual([]);
    expect(isInboundAttachmentOnly(fileEvent!)).toBe(true);
    expect(isInboundAttachmentOnly({ messageType: 'post', fileKey: null, fileName: null, postFiles: null, content: {} })).toBe(false);
  });

  it('falls back to is_at_me true when mentions exist', () => {
    const event = normalizeFeishuEvent({
      header: { app_id: 'cli_mybot' },
      event: {
        sender: { sender_id: { open_id: 'ou_user', union_id: 'on_user' } },
        message: {
          message_id: 'om_legacy', chat_type: 'group', message_type: 'text',
          content: '{"text":"hi"}', is_at_me: true,
          mentions: [{ key: 'cli_other', id: { open_id: 'ou_other' }, name: 'x' }],
        },
      },
    });
    expect(event!.isBotMentioned).toBe(true);
  });

  it('parses SDK flattened event format (header expanded to top level)', () => {
    const event = normalizeFeishuEvent({
      type: 'im.message.receive_v1',
      schema: '2.0',
      event_id: 'evt_flat', event_type: 'im.message.receive_v1', app_id: 'cli_flat',
      create_time: '1', token: 't', tenant_key: 'tk',
      sender: { sender_id: { open_id: 'ou_user', union_id: 'on_user' }, sender_type: 'user' },
      message: {
        message_id: 'om_flat', chat_id: 'oc_g', chat_type: 'group', message_type: 'text',
        content: '{"text":"hi"}',
        mentions: [{ key: 'cli_flat', id: { open_id: 'ou_bot', union_id: 'on_bot' }, name: '机器人' }],
      },
    });
    expect(event).not.toBeNull();
    expect(event!.header?.appId).toBe('cli_flat');
    expect(event!.chatType).toBe('group');
    expect(event!.messageId).toBe('om_flat');
    expect(event!.isBotMentioned).toBe(true);
  });

  it('returns null for unknown chat type and empty message', () => {
    const event = normalizeFeishuEvent({ header: {}, event: { sender: {} } });
    expect(event).toBeNull();
  });

  it('collects bot mention display names alongside isBotMentioned (group /new command detection)', () => {
    const raw = {
      schema: '2.0',
      header: { event_id: 'evt1', event_type: 'im.message.receive_v1', app_id: 'cli_mybot', token: 't' },
      event: {
        sender: { sender_id: { open_id: 'ou_user', union_id: 'on_user' }, sender_type: 'user' },
        message: {
          message_id: 'om_new', chat_id: 'oc_group', chat_type: 'group', message_type: 'text',
          content: '{"text":"@_user_1 /new"}',
          mentions: [
            { key: '@_user_1', id: { open_id: 'ou_mybot', union_id: 'on_mybot' }, name: '我的助手', mentioned_type: 'app' },
            { key: '@_user_2', id: { open_id: 'ou_other', union_id: 'on_other' }, name: '别的机器人', mentioned_type: 'app' },
          ],
        },
      },
    };
    // botOpenId 已知：只命中本机器人的提及，别人机器人的名字不进名单。
    const event = normalizeFeishuEvent(raw, 'ou_mybot');
    expect(event).not.toBeNull();
    expect(event!.isBotMentioned).toBe(true);
    expect(event!.botMentionNames).toEqual(['我的助手']);
    expect(event!.text).toBe('@我的助手 /new');
    // 同一 mention 也不该把群里其他 bot 的名字剥掉。
    const other = normalizeFeishuEvent(raw, 'ou_other');
    expect(other!.botMentionNames).toEqual(['别的机器人']);
    // is_at_me 兜底命中（身份无法确认）时名单为空——指令匹配失败当普通消息，安全默认。
    const fallback = normalizeFeishuEvent({
      header: {},
      event: {
        sender: { sender_id: { open_id: 'ou_user' }, sender_type: 'user' },
        message: {
          message_id: 'om_fallback', chat_id: 'oc_group', chat_type: 'group', message_type: 'text',
          content: '{"text":"@某人 /new"}', is_at_me: true,
          mentions: [{ key: '@_user_9', id: { open_id: 'ou_someone' }, name: '某人' }],
        },
      },
    });
    expect(fallback!.isBotMentioned).toBe(true);
    expect(fallback!.botMentionNames).toEqual([]);
  });

  it('treats Feishu card upgrade-fallback text as empty so placeholder generation runs', () => {
    const event = normalizeFeishuEvent({
      header: { app_id: 'cli_mybot' },
      event: {
        sender: { sender_id: { open_id: 'ou_bot', union_id: 'on_bot' }, sender_type: 'app' },
        message: {
          message_id: 'om_card', chat_id: 'oc_group', chat_type: 'group', message_type: 'interactive',
          content: '{"text":"请升级至最新版本客户端，以查看内容"}',
        },
      },
    });
    expect(event).not.toBeNull();
    expect(event!.messageType).toBe('interactive');
    expect(event!.text).toBe('');
  });

  it('parses message create_time for event ordering checks', () => {
    const event = normalizeFeishuEvent({
      header: { app_id: 'cli_app' },
      event: {
        sender: { sender_id: { open_id: 'ou_user' } },
        message: {
          message_id: 'om_created', chat_id: 'oc_group', chat_type: 'group', message_type: 'text',
          content: '{"text":"hi"}', create_time: '1765000000000',
        },
      },
    });
    expect(event!.createTime).toBe('1765000000000');
  });

  it('keeps createTime null when the event omits it', () => {
    const event = normalizeFeishuEvent({
      header: { app_id: 'cli_app' },
      event: {
        sender: { sender_id: { open_id: 'ou_user' } },
        message: {
          message_id: 'om_no_time', chat_id: 'oc_group', chat_type: 'group', message_type: 'text',
          content: '{"text":"hi"}',
        },
      },
    });
    expect(event!.createTime).toBeNull();
  });

  it('normalizes second-level create_time and rejects invalid values', () => {
    expect(feishuCreateTimeMs('1765000000')).toBe(1765000000000);
    expect(feishuCreateTimeMs('1765000000000')).toBe(1765000000000);
    expect(feishuCreateTimeMs('abc')).toBeNull();
    expect(feishuCreateTimeMs('0')).toBeNull();
    expect(feishuCreateTimeMs(null)).toBeNull();
  });
});
