// 语音输入统一出口（Spec §9 / DAG 节点 voice-input）：纯逻辑，供移动端壳装配与 Node 边界测试共用。
export * from './contract.mjs';
export * from './voice.mjs';
export * from './views.mjs';
export * from './console-transcribe.mjs';
export const isVoiceInputActive = input => input?.state === 'listening' || input?.state === 'transcribing';
