function positiveInteger(value) {
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

function isoMs(value) {
  const t = typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isFinite(t) ? t : null;
}

function ruleIndex(rules) {
  const byName = new Map();
  for (const rule of Array.isArray(rules) ? rules : []) if (rule?.name) byName.set(rule.name, rule);
  return byName;
}

function eventSubject(run) {
  const list = Array.isArray(run?.events) ? run.events : [];
  const hit = list.find(event => typeof event?.subject === 'string' && event.subject);
  return hit ? hit.subject : '';
}

// Hub 的 run 行自带 lane（事件 subject 落库，timer/manual 轮次为 ''），优先用它；
// 只有读不到 lane 的旧响应或测试构造才回退到事件 subject，避免同 subject 的串行归因失真。
function runLane(run, rule) {
  if (typeof run?.lane === 'string') return rule?.parallel ? run.lane : '';
  return rule?.parallel ? eventSubject(run) : '';
}

// 按 Hub claimNext 的闸门顺序复算一条排队 run 被什么卡住（与容量基线 §2 同一组名字）。
// 暂停事实优先读 state.pauses；Hub 响应只带 lines[].paused 时按规则名兜底。
// until 读不懂（缺字段或无法解析）按「仍在暂停」处理：宁可不归因成可派发，也不把暂停误判成过期。
function pauseOf(ctx, ruleName) {
  const pause = ctx.pauses.get(ruleName) ?? ctx.linePauses.get(ruleName);
  if (!pause) return null;
  if (pause.until === null || pause.until === undefined) return true;
  const until = isoMs(pause.until);
  return until === null ? true : until > ctx.now;
}

function blockedBy(run, ctx) {
  const rule = ctx.rules.get(run?.rule);
  if (!rule) return 'no-rule';
  if (pauseOf(ctx, run.rule)) return 'paused';
  const agentFor = run.agent || rule.to;
  if (!agentFor || (ctx.agents && Object.keys(ctx.agents).length && !ctx.agents[agentFor])) return 'no-agent';
  const maxActive = Number.isSafeInteger(rule.maxActive) && rule.maxActive > 0 ? rule.maxActive : null;
  const notBefore = isoMs(run.notBefore);
  if (notBefore !== null && notBefore > ctx.now) return 'not-before';
  const grp = rule.group || run.rule;
  const lane = runLane(run, rule);
  if (ctx.claimedLanes.has(`${grp}\u0000${lane}`)) return 'lane-busy';
  if ((ctx.claimedByGroup.get(grp) || 0) >= ctx.groupLimit(grp)) return 'group-parallel';
  if (maxActive !== null && (ctx.claimedByRule.get(run.rule) || 0) >= maxActive) return 'rule-max-active';
  const agent = run.agent || rule.to;
  const agentLimit = ctx.agentMaxActive(agent);
  if (agentLimit !== null && (ctx.claimedByAgent.get(agent) || 0) >= agentLimit) return 'agent-max-active';
  return 'dispatchable-pending';
}

/**
 * 空槽归因（PRD §2 / 基线 §2 口径）：容量已满、无排队、或排队被哪道闸门卡住、还是有可派却没派；算不出就 unverified。
 * 需要调用方把 rules/agents（rules.json 原始条目）传进来才能复算闸门；缺了只能给 no-queue / capacity-reached / unverified。
 */
function emptySlotReason(state, running, queued, capacity, options) {
  if (capacity === null) return 'unverified';
  if (running >= capacity) return 'capacity-reached';
  if (queued === 0) return 'no-queue';
  const rules = ruleIndex(options.rules);
  if (!rules.size) return 'unverified';
  const agents = options.agents && typeof options.agents === 'object' ? options.agents : {};
  const groupParallel = (grp) => {
    for (const rule of rules.values()) if ((rule.group || rule.name) === grp) return positiveInteger(rule.parallel) ?? 1;
    return 1;
  };
  const claimed = state.runs.filter(run => run?.state === 'claimed');
  const ctx = {
    now: isoMs(state.now) ?? Date.now(),
    rules,
    agents,
    pauses: new Map((Array.isArray(state.pauses) ? state.pauses : []).map(item => [item?.name, item])),
    linePauses: new Map((Array.isArray(state.lines) ? state.lines : [])
      .filter(line => line?.name && line.paused).map(line => [line.name, line.paused])),
    claimedLanes: new Set(claimed.map(run => {
      const rule = rules.get(run?.rule);
      return `${rule?.group || run?.rule}\u0000${runLane(run, rule)}`;
    })),
    claimedByGroup: new Map(),
    claimedByRule: new Map(),
    claimedByAgent: new Map(),
    groupLimit: groupParallel,
    agentMaxActive: (agent) => positiveInteger(agents[agent]?.maxActive),
  };
  for (const run of claimed) {
    const grp = rules.get(run?.rule)?.group || run?.rule;
    ctx.claimedByGroup.set(grp, (ctx.claimedByGroup.get(grp) || 0) + 1);
    ctx.claimedByRule.set(run?.rule, (ctx.claimedByRule.get(run?.rule) || 0) + 1);
    const agent = run?.agent || rules.get(run?.rule)?.to;
    if (agent) ctx.claimedByAgent.set(agent, (ctx.claimedByAgent.get(agent) || 0) + 1);
  }
  const counts = new Map();
  for (const run of state.runs.filter(item => item?.state === 'queued')) {
    const reason = blockedBy(run, ctx);
    counts.set(reason, (counts.get(reason) || 0) + 1);
  }
  const first = [...counts.entries()].sort((a, b) => b[1] - a[1])[0];
  return first ? first[0] : 'unverified';
}

export function buildCapacityStatus(state, { workerCapacity = null, dagRuns = [], rules = null, agents = null } = {}) {
  const configuredCapacity = positiveInteger(workerCapacity);
  if (!Array.isArray(state?.runs)) {
    return {
      running: null,
      queued: null,
      configuredCapacity,
      dispatchable: null,
      waitingReason: 'unknown',
      emptySlotReason: null,
    };
  }

  const running = state.runs.filter(run => run?.state === 'claimed').length;
  const queued = state.runs.filter(run => run?.state === 'queued').length;
  let waitingReason = queued === 0
    ? 'none'
    : configuredCapacity !== null && running >= configuredCapacity
      ? 'configured-capacity-reached'
      : 'unverified';

  const dags = dagRuns.filter(run => !['done', 'cancelled', 'abandoned', 'blocked_unknown'].includes(run.status))
    .map(run => ({ runId: run.runId, planId: run.planId, dispatchStatus: run.dispatchStatus || run.publish?.dispatchStatus || null }));
  const statuses = dags.map(dag => dag.dispatchStatus);
  if (dags.length && queued === 0) {
    if (statuses.some(status => !status || status.counts?.unknown > 0)) waitingReason = 'unverified';
    else {
      const status = statuses.find(item => item.counts?.runnableUndispatched > 0)
        || statuses.find(item => item.counts?.blocked > 0 || item.counts?.gated > 0 || item.counts?.upstreamBlocked > 0)
        || statuses.find(item => !['active', 'terminal', 'no_runnable_work'].includes(item.waitingReason));
      if (status) {
        waitingReason = status.waitingReason === 'dependency_waiting'
          ? (status.counts?.upstreamBlocked > 0 ? 'failure-blocked' : 'dependency-wait')
          : status.waitingReason === 'paused_or_gated' && status.counts?.blocked > 0 ? 'failure-blocked' : status.waitingReason;
      }
    }
  }

  return {
    running,
    queued,
    configuredCapacity,
    // Hub state has no authoritative cross-rule runnable set or effective-limit view.
    // Do not infer available slots from a static configured capacity.
    dispatchable: null,
    waitingReason,
    emptySlotReason: emptySlotReason(state, running, queued, configuredCapacity, { rules, agents }),
    ...(dags.length ? { dags } : {}),
  };
}
