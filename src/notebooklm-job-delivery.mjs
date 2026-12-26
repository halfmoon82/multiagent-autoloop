// 宿主侧 NotebookLM 完成投递桥：5 秒无模型轮询本地任务状态，非打断、恰好一次回传发起会话。
const KIND_LABELS = {
  sourceQa: '多来源引用问答',
  fastResearch: 'Fast Research',
  deepResearch: 'Deep Research',
  studioMindmap: 'Studio 思维导图',
  studioReport: 'Studio 研究报告',
};

export function formatNotebooklmDeliveryMessage(job) {
  const kindLabel = KIND_LABELS[job.kind] || KIND_LABELS[job.capability] || '研究任务';
  const durationSec = Number.isFinite(job.durationMs) && job.durationMs > 0 ? Math.round(job.durationMs / 1000) : null;
  const durationText = durationSec === null ? '' : ` · 耗时 ${durationSec < 60 ? `${durationSec} 秒` : `${Math.floor(durationSec / 60)} 分 ${durationSec % 60} 秒`}`;
  const safeUrl = typeof job.notebookUrl === 'string' && job.notebookUrl.startsWith('https://')
    ? job.notebookUrl.replace(/[\s)]+/g, '').slice(0, 500) : '';
  const linkLine = safeUrl ? `原笔记本：[点击打开 Notebook](${safeUrl})` : '';
  if (job.status === 'waiting_login') {
    const header = `【NotebookLM 任务等待登录】${job.title || kindLabel}（${kindLabel}）`;
    const body = '后台任务遇到本机 Google 登录失效或人机验证，尚未完成研究。请在插件面板点「打开本机登录窗口」亲自完成登录，再点「重新检测登录」；恢复后如需继续这项研究，请重新发起任务。';
    const footer = [linkLine, '这是后台研究任务等待登录的通知，请如实转告用户并引导其完成上述登录操作，不要把它当作已完成的研究结果交付，也不要自动重新发起研究。'].filter(Boolean).join('\n');
    return [header, body, footer].filter(Boolean).join('\n\n');
  }
  if (job.status === 'failed') {
    const header = `【NotebookLM 研究失败】${job.title || kindLabel}（${kindLabel}${durationText}）`;
    const reason = String(job.errorMessage || job.errorCode || '未报告具体原因').slice(0, 1200);
    const footer = [linkLine, '这是后台研究任务失败的通知，请如实告知用户失败原因，不要把它当作已完成的研究结果交付，也不要自动重新发起研究。'].filter(Boolean).join('\n');
    const budget = Math.max(200, 3700 - header.length - footer.length - 20);
    return [header, `失败原因：${reason}`.slice(0, budget), footer].filter(Boolean).join('\n\n');
  }
  const header = `【NotebookLM 研究完成】${job.title || kindLabel}（${kindLabel}${durationText}）`;
  const footerLines = [
    safeUrl ? `原笔记本：[点击打开 Notebook](${safeUrl})` : '',
    job.reportPath ? `完整报告已保存为本地 Markdown：${job.reportPath}` : '',
    '这是后台研究任务完成结果，请直接整理交付给用户，不要再次调用插件发起新研究。',
  ].filter(Boolean);
  const budget = 3700 - header.length - footerLines.join('\n').length - 8;
  const summary = String(job.summaryText || '').slice(0, Math.max(200, budget));
  return [header, summary, footerLines.join('\n')].filter(Boolean).join('\n\n');
}

function extractJobs(result) {
  if (Array.isArray(result?.structuredContent?.jobs)) return result.structuredContent.jobs;
  const text = result?.content?.[0]?.text;
  if (typeof text === 'string') {
    try { const parsed = JSON.parse(text); return Array.isArray(parsed?.jobs) ? parsed.jobs : []; } catch { return []; }
  }
  return [];
}

function isSessionUnavailable(session) {
  if (!session) return true;
  return Boolean(session.closed || ['closed', 'closing', 'error'].includes(String(session.status || '')));
}

export function createNotebooklmJobDelivery({
  sessionPlugins,
  schedulingSessions,
  intervalMs = 5000,
  log = () => {},
} = {}) {
  let timer = null;
  let inFlight = false;
  let stopped = false;

  async function isPluginEnabled() {
    if (typeof sessionPlugins?.list !== 'function' || typeof sessionPlugins?.callTool !== 'function') return false;
    try {
      return ((await sessionPlugins.list()) || []).some(p => p.id === 'notebooklm' && p.enabled);
    } catch { return false; }
  }

  async function confirm(job, outcome) {
    try {
      await sessionPlugins.callTool('notebooklm', {
        name: 'notebooklm_confirm_delivery',
        arguments: { jobId: job.jobId, claimId: job.deliveryClaimId, outcome },
      });
    } catch (error) {
      log(`NotebookLM 投递状态确认失败：${error?.code || 'error'}`);
    }
  }

  async function tick() {
    if (inFlight || stopped) return { skipped: true, delivered: 0 };
    inFlight = true;
    let delivered = 0;
    try {
      if (!(await isPluginEnabled())) return { delivered: 0 };
      const result = await sessionPlugins.callTool('notebooklm', {
        name: 'notebooklm_claim_deliverables',
        arguments: { limit: 5 },
      });
      const jobs = extractJobs(result);
      for (const job of jobs) {
        if (stopped || !job?.jobId || !job?.deliveryClaimId) continue;
        const originSessionId = String(job.originSessionId || '');
        if (!originSessionId || Number(job.deliveryAttempts || 1) > 15) {
          await confirm(job, 'session_unavailable');
          continue;
        }
        try {
          const listed = typeof schedulingSessions?.list === 'function'
            ? await schedulingSessions.list({ id: originSessionId }) : [];
          const candidates = Array.isArray(listed) ? listed : (Array.isArray(listed?.items) ? listed.items : []);
          const session = candidates.find(item => String(item?.id) === originSessionId) || null;
          if (isSessionUnavailable(session)) {
            await confirm(job, 'session_unavailable');
            continue;
          }
          await schedulingSessions.send(originSessionId, formatNotebooklmDeliveryMessage(job), { interrupt: false });
          await confirm(job, 'delivered');
          delivered++;
        } catch (error) {
          if ([400, 404, 409].includes(error?.status) || /会话不存在|会话已关闭|异常状态/.test(String(error?.message || ''))) {
            await confirm(job, 'session_unavailable');
          } else {
            await confirm(job, 'retry');
            log(`NotebookLM 投递稍后重试：${error?.code || error?.message || 'send-failed'}`);
          }
        }
      }
      return { delivered };
    } catch (error) {
      log(`NotebookLM 投递巡检跳过：${error?.code || 'plugin-unavailable'}`);
      return { delivered: 0, error: error?.message || 'error' };
    } finally {
      inFlight = false;
    }
  }

  return {
    tick,
    start() {
      if (timer || stopped) return;
      timer = setInterval(() => { tick().catch(() => {}); }, Math.max(1000, intervalMs));
      timer.unref?.();
    },
    stop() {
      stopped = true;
      if (timer) { clearInterval(timer); timer = null; }
    },
  };
}
