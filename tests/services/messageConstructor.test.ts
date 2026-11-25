// 消息构造函数单元测试
// 运行：npm run test -- tests/services/messageConstructor.test.ts
// 目标：覆盖消息结构、默认状态、自定义状态、空内容、ID 唯一性。

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { constructMessage, type Message } from '../../services/messageConstructor';

const mockUserId = 'user-123';
const mockConversationId = 'conv-456';

describe('constructMessage', () => {
    it('should create a message with correct structure', () => {
        const content = 'Hello, world!';
        const message = constructMessage(content, mockUserId, mockConversationId);

        assert.ok(message !== undefined);
        assert.strictEqual(message.content, content);
        assert.strictEqual(message.sender_id, mockUserId);
        assert.strictEqual(message.conversation_id, mockConversationId);
        assert.strictEqual(message.status, 'sending');
        assert.equal(typeof message.id, 'string');
        assert.ok(message.id.length > 0);
        assert.equal(typeof message.sent_at, 'string');
        assert.ok(!isNaN(new Date(message.sent_at).getTime()));
    });

    it('should create unique IDs for different messages', () => {
        const message1 = constructMessage('Message 1', mockUserId, mockConversationId);
        const message2 = constructMessage('Message 2', mockUserId, mockConversationId);

        assert.notStrictEqual(message1.id, message2.id);
    });

    it('should handle empty content correctly', () => {
        const message = constructMessage('', mockUserId, mockConversationId);
        assert.strictEqual(message.content, '');
    });

    it('should set default status to sending', () => {
        const message = constructMessage('Test', mockUserId, mockConversationId);
        assert.strictEqual(message.status, 'sending');
    });

    it('should accept custom status when provided', () => {
        const message = constructMessage('Test', mockUserId, mockConversationId, 'sent');
        assert.strictEqual(message.status, 'sent');
    });
});
