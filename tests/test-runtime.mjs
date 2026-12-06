
test('状态复合：任务已终态后，接单事件不再支撑 running/blocked', () => {
  const events = [
    { type: 'task.claimed', actor: 'chat-ui-1', task: 'TSK-X-001', seq: 1, mergeSeq: 1, ts: '2026-01-01T00:00:00.000Z' },
  ];
  const projected = projectAgent(events, 'chat-ui-1', null, { session: true });
  assert.equal(projected.state, 'running');
  assert.equal(projected.stateEventType, 'task.claimed');
  const noTask = reconcileAgentState(projected, false);
  assert.equal(noTask.state, 'idle');
  assert.equal(noTask.stateSource, 'event');
  const withTask = reconcileAgentState(projected, true);
  assert.equal(withTask.state, 'running');
});
