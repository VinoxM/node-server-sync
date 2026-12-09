import { z } from 'zod';
import { defineConfigSection } from '../defineConfigSection.js';

const httpUrlSchema = z.url();

export default defineConfigSection({
    id: 'ai',
    title: '下游 AI 模型服务',
    description: 'BGE-M3 向量嵌入、Sakura 日中翻译与 Qwen 通用大模型下游服务地址。',
    order: 60,
    prefix: 'down-stream',
    fields: {
        'bge-m3.baseURL': {
            schema: httpUrlSchema,
            typeLabel: 'url',
            description: 'BGE-M3 向量嵌入服务 Base URL（不含 /v1/embeddings 后缀）',
            hotReload: true
        },
        'sakura.baseURL': {
            schema: httpUrlSchema,
            typeLabel: 'url',
            description: 'Sakura 日中翻译服务 Base URL（不含 /v1/chat/completions 后缀）',
            hotReload: true
        },
        'qwen.baseURL': {
            schema: httpUrlSchema,
            typeLabel: 'url',
            description: 'Qwen 通用大语言模型服务 Base URL',
            hotReload: true
        }
    }
});
