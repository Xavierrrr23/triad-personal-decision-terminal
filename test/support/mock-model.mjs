// Loaded only in the isolated HTTP test process.
globalThis.fetch = async (url, options) => {
  const payload = JSON.parse(options.body);
  const jev = url === 'https://api.typesafe.ai/v1/systemone';
  const {messages} = payload;
  const rules = jev ? payload.questions : JSON.parse(messages[0].content.split('规则：').at(-1));
  const state = jev ? payload.state : JSON.parse(messages[1].content);
  if (jev && (options.headers.Authorization !== 'Bearer test-jev' || payload.model !== 'jev-1.13.0')) {
    throw new Error('Wrong Jev credentials or model');
  }
  const fixture = {
    entry: 'agenda', signal: 'personal_direction', subject: 'user_self',
    choiceShape: 'single', safetyContext: 'none', activity: 'indoor_or_low_risk',
    pressureContext: 'ordinary_social_pressure', financialImpact: 'threatens_basic_needs',
    proposalClarity: 'clear',
  };
  if (rules.entry && state.includes('模拟上游繁忙')) return new Response(null, {status:429});
  if (process.env.TRIAD_TEST_TRACE === '1' && !rules.entry) {
    const {original, proposal} = state;
    process.send({provider:jev?'jev':'deepseek',role:Object.keys(rules)[0], original, proposal});
  }
  if (rules.entry && process.env.TRIAD_TEST_TRACE !== '1') {
    process.send('screening');
    await new Promise(resolve => process.once('message', resolve));
  }
  const values = {};
  for (const [id, rule] of Object.entries(rules)) {
    values[id] = rule.type === 'noul' ? true : fixture[id] ?? Object.keys(rule.criteria)[0];
  }
  if (jev) return Response.json({answers:Object.fromEntries(Object.entries(values).map(([id,value]) =>
    [id, typeof value === 'boolean' ? {noul:Number(value)} : {choice:value}]))});
  if (rules.entry) values.signal = {type:'choice', value:values.signal};
  return Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(values) } }] });
};
