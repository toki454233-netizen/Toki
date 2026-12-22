// Toki 提供给 AI 软件的 MCP 工具清单（Toki 主程序和传话脚本共用）
'use strict';

const SERVER_INFO = { name: 'toki', title: 'Toki 批量出图', version: '1.1.1' };
const SUPPORTED_PROTOCOLS = ['2025-06-18', '2025-11-25', '2025-03-26', '2024-11-05'];
const INSTRUCTIONS = '先用 toki_status 确认 Toki 在运行；出图会消耗账号额度，开始前最好先跟用户确认数量；出图是异步的，用 toki_get_job 查看进度。';

const PROMPTS_SCHEMA = {
  type: 'array',
  description: '提示词列表。每条可以是字符串，也可以是 {"prompt": "提示词", "name": "文件名（可选）"}',
  items: {
    anyOf: [
      { type: 'string' },
      { type: 'object', properties: { prompt: { type: 'string' }, name: { type: 'string' } }, required: ['prompt'] }
    ]
  }
};
const SHEET_SCHEMA = {
  type: 'object',
  description: '改为直接从公开的 Google 表格读提示词（提示词不用经过 AI 软件）。和 prompts 二选一',
  properties: {
    url: { type: 'string', description: 'Google 表格链接（需「知道链接的任何人可查看」）' },
    columns: { type: 'array', items: { type: 'integer' }, description: '要用第几个提示词列（从 1 开始，先用 toki_read_sheet 查看）。表里只有一个提示词列时可以不填' }
  },
  required: ['url']
};

const TOOLS = [
  {
    name: 'toki_status',
    title: '查看 Toki 状态',
    description: '查看 Toki 现在是否在出图、GPT 和批量 Flow 页各有多少任务在排队/完成/失败、可用账号数、AI 放大设置。flow_page_engine 是批量 Flow 页现在用哪个出图（flow 或 gemini，由用户在页面上选）。',
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true }
  },
  {
    name: 'toki_list_accounts',
    title: '查看账号池',
    description: '列出 Flow、Gemini 和 GPT 账号的名字、状态（可用/冷却/失效）和已出图数量。不会返回 Cookie 等敏感信息。',
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true }
  },
  {
    name: 'toki_read_sheet',
    title: '读取云端表格',
    description: '读取公开的 Google 表格，返回里面有哪些提示词列、每列多少条、示例文件名和提示词开头。用来决定 toki_gpt_generate / toki_flow_generate 的 sheet.columns。',
    inputSchema: { type: 'object', properties: { url: { type: 'string', description: 'Google 表格链接' } }, required: ['url'] },
    annotations: { readOnlyHint: true, openWorldHint: true }
  },
  {
    name: 'toki_gpt_generate',
    title: '用 ChatGPT 出图',
    description: '把提示词交给 Toki 用 ChatGPT 账号池出图（会消耗 ChatGPT 出图额度）。任务会出现在 Toki 的「GPT 出图」页面。如果已经在出图，会追加到队列。返回 job_id，用 toki_get_job 查看进度和图片路径。',
    inputSchema: {
      type: 'object',
      properties: {
        prompts: PROMPTS_SCHEMA,
        sheet: SHEET_SCHEMA,
        folder: { type: 'string', description: '保存的子文件夹名，默认「GPT出图」' },
        ref_images: { type: 'array', items: { type: 'string' }, description: '垫图（参考图）的本机完整路径，可选，最多 10 张' }
      }
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true }
  },
  {
    name: 'toki_flow_generate',
    title: '用 Google Flow / Gemini 出图',
    description: '新建一个「批量 Flow」工作组并开始出图。用 Flow 还是 Gemini 由用户在该页面顶部选择，返回的 engine 会说明这次用的是哪个（会消耗对应账号的额度）。任务会出现在 Toki 的「批量 Flow」页面，已经在出图时会追加到队列。返回 job_id，用 toki_get_job 查看进度和图片路径。',
    inputSchema: {
      type: 'object',
      properties: {
        prompts: PROMPTS_SCHEMA,
        sheet: SHEET_SCHEMA,
        group_name: { type: 'string', description: '工作组名字（也是保存文件夹名，前面会自动加编号）' },
        ref_images: { type: 'array', items: { type: 'string' }, description: '整组共用的垫图本机完整路径，可选，最多 10 张' }
      }
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true }
  },
  {
    name: 'toki_get_job',
    title: '查看任务进度',
    description: '查看某个 job 里每张图的状态（排队/生成中/完成/失败）和已保存的图片路径。',
    inputSchema: { type: 'object', properties: { job_id: { type: 'string' } }, required: ['job_id'] },
    annotations: { readOnlyHint: true }
  },
  {
    name: 'toki_stop',
    title: '停止出图',
    description: '停止出图。传 job_id 时只停这一次任务（推荐，不影响别人或其他 AI 软件下的任务：还没开始的取消，正在出的出完为止）；不传 job_id 时按 target 停掉整个队列。已经出好的图不受影响。',
    inputSchema: { type: 'object', properties: {
      job_id: { type: 'string', description: '只停这个任务（toki_gpt_generate / toki_flow_generate 返回的 job_id）' },
      target: { type: 'string', enum: ['gpt', 'flow', 'all'], description: '不传 job_id 时，停整个哪个队列，默认 all' }
    } },
    annotations: { readOnlyHint: false, destructiveHint: false }
  }
];

const TOOL_TO_CMD = {
  toki_status: 'status',
  toki_list_accounts: 'list_accounts',
  toki_read_sheet: 'read_sheet',
  toki_gpt_generate: 'gpt_generate',
  toki_flow_generate: 'flow_generate',
  toki_get_job: 'get_job',
  toki_stop: 'stop'
};

module.exports = { SERVER_INFO, SUPPORTED_PROTOCOLS, INSTRUCTIONS, TOOLS, TOOL_TO_CMD };
