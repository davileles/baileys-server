// Teste sem rede: node scripts/teste-comandos-adesao.mjs
// Extrai do server.js so as funcoes da fila de comandos e da fila lenta de
// adesao e roda com dubles (nada do servidor e carregado).
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';

const fonte = readFileSync(new URL('../server.js', import.meta.url), 'utf-8');
const linhas = fonte.split('\n');
function funcao(nome) {
  const achadas = linhas.flatMap((l, n) => new RegExp('^(async )?function ' + nome + '\\(').test(l) ? [n] : []);
  assert.equal(achadas.length, 1, nome + ' deve existir uma vez no server.js');
  const i = achadas[0];
  if (/\}\s*$/.test(linhas[i])) return linhas[i];
  return linhas.slice(i, linhas.indexOf('}', i) + 1).join('\n');
}
function constante(nome) {
  const l = linhas.filter(x => x.startsWith('const ' + nome + ' ') || x.startsWith('const ' + nome + '='));
  assert.equal(l.length, 1, nome + ' deve existir uma vez no server.js');
  return l[0];
}
const linhaUnica = (re) => { const l = linhas.filter(x => re.test(x)); assert.equal(l.length, 1, String(re)); return l[0]; };
const acoes = fonte.match(/^const CG_ACOES = new Set\(\[[\s\S]*?\]\);/m)[0];

const codigo = [acoes,
  ...['CG_ACOES_REMOVEM', 'CG_ARQUIVO_ENTRADA', 'CG_VALIDADE_MS', 'CG_MAX_POR_RODADA', 'CG_MAX_RESULTADOS', '_cgAvisados', '_cgEhTico', '_cgEhGrupo',
    'FA_PAUSA_MS', 'FA_JANELA_H', 'FA_MAX_PRINCIPAL_DIA', 'FA_MAX_TICO_DIA', 'FA_MAX_ALVO_DIA', 'FA_DESCANSO_EXEC_MS',
    'FA_ADD_POR_LINK', 'FA_EXEC_SEM_ADD', 'FA_RE_GROWTH_LOCK', 'FA_ADIAR_GROWTH_MS', '_faAdiado'].map(constante),
  linhaUnica(/^let _cgUltimoAvisoLeitura/),
  ...['_cgComandoVigente', '_cgAvisarUmaVez', '_cgNumerosTrocarErro', '_cgNumerosTrocarEspera', '_cgNumerosTrocar',
    '_cgFilaResumo', '_cgFilaSituacao', '_cgFilaAdicionar', '_cgFilaControle', '_cgExecutar', 'processarComandosGrupos',
    '_fa', '_faContar', '_faContarAlvo', '_faTetoAlvo', '_faCabeHoje', '_faDescansando', '_faEscolherExecutor', '_faPausar',
    '_faExecutar', '_faResumo', '_gmMeta'].map(funcao),
].join('\n');

const g = (n) => '1203630000000' + String(n).padStart(2, '0') + '@g.us';

// contas: { 'tico-02': { [jid]: 'admin' | 'membro' } }; donos: { [jid]: conta }
function mundo({ contas = {}, donos = {}, censo = [], fila = null, naoPronta = {}, abertos = [], semInfo = [] } = {}) {
  const m = { gravacoes: [], agendou: [], salvou: 0, avisos: [], chamadas: [], comandos: [], hoje: '2026-12-30' };
  m.mapa = { ...donos };
  // Metadata do grupo e a mesma para todas as contas que participam dele.
  const grupos = {};
  const poe = (jid, id, admin) => { (grupos[jid] ||= { subject: 'G', participants: [], ...(semInfo.includes(jid) ? {} : { announce: !abertos.includes(jid) }) }).participants.push({ id, admin }); return grupos[jid]; };
  m.entrou = (jid, id) => { retratos.find(r => r.id === id).mapa[jid] = poe(jid, id, null); };
  const retratos = Object.entries(contas).map(([id, gs]) => ({ id,
    mapa: Object.fromEntries(Object.entries(gs).map(([jid, papel]) => [jid, poe(jid, id, papel === 'admin' ? 'admin' : null)])),
    sock: { id,
      groupInviteCode: async () => { m.chamadas.push('link:' + id); return 'CODIGO'; },
      groupAcceptInvite: async () => { m.chamadas.push('entra:' + id); },
      groupParticipantsUpdate: async (jid, alvo, tipo) => { m.chamadas.push(tipo + ':' + id); return [{ status: '200' }]; } } }));
  m.retratos = retratos;
  const est = m.est = { resultados: [] };
  const ctx = vm.createContext({ process: { env: {} }, clearTimeout: () => {}, SESSAO_DIR: '', FA_PATH: 'x',
    console: { log() {}, warn: (x) => m.avisos.push(x) },
    existsSync: () => !!fila, readFileSync: () => JSON.stringify(fila),
    NOMES_GRUPOS: new Map([[g(1), 'Grupo #01']]), TENANT_PADRAO: 'tsp',
    _gmRetratos: async () => retratos, _gmContas: () => retratos.map(r => ({ id: r.id, sock: r.sock })),
    _gmEuNoGrupo: (s, md) => md?.participants.find(p => p.id === s.id) || null, _gmHoje: () => m.hoje, _gaJidDoAlvo: () => 'x',
    numerosGrupo: () => ({ ativo: true, mapa: m.mapa }), salvarNumerosGrupo: (d) => { m.gravacoes.push(d); m.mapa = d.mapa; },
    censoAlvos: () => censo, _faAtribuicaoPronta: (c) => naoPronta[c] || null,
    _faSalvar: () => { m.salvou++; }, _faAgendar: (ms) => { m.agendou.push(ms); vm.runInContext('_fa.timer = {}; _fa().proximaEm = new Date(Date.now() + ' + ms + ').toISOString();', ctx); },
    lerJsonDoRepoDados: async () => ({ comandos: m.comandos }), _cgCarregar: () => est, _cgSalvar: () => {},
    registrarAlerta: async () => {}, _gaCandidatosExecutor: () => [], _shieldCarregar: () => ({}) });
  vm.runInContext(codigo + '\nthis.api = { _cgExecutar, processarComandosGrupos, _fa, _faExecutar, _faResumo };', ctx);
  return Object.assign(m, ctx.api);
}
const igual = (a, b) => assert.deepEqual(JSON.parse(JSON.stringify(a)), b);   // objetos do vm tem outro prototipo

const casos = [];
const teste = (nome, fn) => casos.push([nome, fn]);

teste('trocar: so admin, equilibra pela carga, sem admin fica e e listado', async () => {
  const contas = {
    'tico-03': { [g(1)]: 'admin', [g(2)]: 'admin', [g(3)]: 'admin', [g(4)]: 'membro', [g(5)]: 'membro' },
    'tico-04': { [g(1)]: 'admin', [g(2)]: 'admin', [g(3)]: 'admin', [g(4)]: 'admin' } };
  const donos = { [g(1)]: 'tico-05', [g(2)]: 'tico-05', [g(3)]: 'tico-05', [g(4)]: 'tico-05', [g(5)]: 'tico-05', [g(6)]: 'tico-03', [g(7)]: 'tico-02' };
  const m = mundo({ contas, donos });
  const r = await m._cgExecutar({ acao: 'numeros-trocar', de: 'tico-05', para: ['tico-03', 'tico-04'] });
  assert.equal(r.ok, false);
  igual(r.dados.trocados.map(x => x.para), ['tico-04', 'tico-03', 'tico-04', 'tico-04']);
  igual(r.dados.semAdmin.map(x => x.jid), [g(5)]);
  igual(r.dados.carga, { 'tico-05': 1, 'tico-03': 2, 'tico-02': 1, 'tico-04': 3 });
  assert.equal(m.gravacoes.length, 1);
  igual(Object.keys(m.gravacoes[0]), ['mapa']);            // `ativo` preservado
  assert.equal(m.mapa[g(5)], 'tico-05');
  assert.equal(m.mapa[g(7)], 'tico-02');
});
teste('trocar: `de` ainda admin mantem; jids limita; nada mudou = nao grava', async () => {
  const contas = { 'tico-05': { [g(1)]: 'admin' }, 'tico-03': { [g(1)]: 'admin', [g(2)]: 'admin', [g(3)]: 'admin' } };
  const donos = { [g(1)]: 'tico-05', [g(2)]: 'tico-05', [g(3)]: 'tico-05' };
  let m = mundo({ contas, donos });
  let r = await m._cgExecutar({ acao: 'numeros-trocar', de: 'tico-05', para: ['tico-03'], jids: [g(1)] });
  assert.equal(r.ok, true);
  assert.equal(r.dados.mantidos.length, 1);
  assert.equal(m.gravacoes.length, 0);
  r = await m._cgExecutar({ acao: 'numeros-trocar', de: 'tico-05', para: ['tico-03'], jids: [g(1), g(2)] });
  igual(m.mapa, { [g(1)]: 'tico-05', [g(2)]: 'tico-03', [g(3)]: 'tico-05' });
});
teste('trocar: grupo aberto aceita membro; admin tem preferencia; so-admins e sem metadata nao', async () => {
  const contas = {
    'tico-05': { [g(1)]: 'membro', [g(2)]: 'membro' },
    'tico-03': { [g(2)]: 'membro', [g(3)]: 'membro', [g(4)]: 'membro', [g(5)]: 'membro', [g(1)]: 'admin' },
    'tico-04': { [g(3)]: 'membro', [g(4)]: 'admin' } };
  const donos = Object.fromEntries([1, 2, 3, 4, 5, 6].map(n => [g(n), 'tico-05']).concat([[g(7), 'tico-03'], [g(8), 'tico-04'], [g(9), 'tico-04'], [g(10), 'tico-04']]));
  // 1: aberto, `de` membro · 2: so-admins, todos membros · 3: aberto, menor carga
  // 4: aberto, admin vence membro mais leve · 5: announce desconhecido · 6: ninguem no grupo
  const m = mundo({ contas, donos, abertos: [g(1), g(3), g(4)], semInfo: [g(5)] });
  const r = await m._cgExecutar({ acao: 'numeros-trocar', de: 'tico-05', para: ['tico-04', 'tico-03'] });
  igual(r.dados.mantidos.map(x => x.jid), [g(1)]);
  igual(r.dados.trocados.map(x => [x.jid, x.para]), [[g(3), 'tico-03'], [g(4), 'tico-04']]);
  igual(r.dados.semAdmin.map(x => x.jid), [g(2), g(5), g(6)]);
  assert.equal(r.ok, false);
});
teste('trocar: invalidos recusados sem gravar', async () => {
  const m = mundo({ donos: { [g(1)]: 'tico-05' } });
  for (const c of [{ de: 'principal', para: ['tico-03'] }, { de: 'tico-05', para: ['principal'] }, { de: 'tico-05', para: [] }, { de: 'tico-05' },
    { de: 'tico-05', para: ['tico-05'] }, { de: 'tico-05', para: ['tico-03', 'tico-03'] }, { de: 'tico-05', para: ['tico-03'], jids: [] },
    { de: 'tico-05', para: ['tico-03'], jids: ['x'] }, { de: 'tico-05', para: ['tico-1', 'tico-2', 'tico-3', 'tico-4', 'tico-6', 'tico-7'] }]) {
    assert.equal((await m._cgExecutar({ acao: 'numeros-trocar', ...c })).ok, false, JSON.stringify(c));
  }
  assert.equal(m.gravacoes.length, 0);
});
teste('rodada: destino que nao pode enviar espera; invalido falha na hora', async () => {
  const naoPronta = { 'tico-03': 'em quarentena' };
  const m = mundo({ contas: { 'tico-03': { [g(1)]: 'admin' } }, donos: { [g(1)]: 'tico-05' }, naoPronta });
  const base = { criadoEm: new Date().toISOString(), acao: 'numeros-trocar', de: 'tico-05' };
  m.comandos = [{ ...base, id: 'cmd-1', para: ['tico-03'] }, { ...base, id: 'cmd-2', para: ['tico-04'] }, { ...base, id: 'cmd-3', para: ['xx'] }];
  await m.processarComandosGrupos(); await m.processarComandosGrupos();
  igual(m.est.resultados.map(r => [r.id, r.ok]), [['cmd-3', false]]);
  assert.equal(m.avisos.filter(x => /aguardando conta de destino/.test(x)).length, 2);   // um aviso por comando
  delete naoPronta['tico-03'];
  await m.processarComandosGrupos();
  igual(m.est.resultados.map(r => [r.id, r.ok]), [['cmd-1', true], ['cmd-3', false]]);
  assert.equal(m.mapa[g(1)], 'tico-03');
});
teste('adicionar: pares add/promote, sem duplicar, limpa atribuicao antiga, sem principal', async () => {
  const fila = { passos: [], relatorioFinal: true, atribuicoes: [
    { jid: g(1), conta: 'tico-05', feitoEm: 'x' }, { jid: g(1), conta: 'tico-04', feitoEm: 'x' }, { jid: g(9), conta: 'tico-05', feitoEm: 'x' }] };
  const m = mundo({ censo: [g(1)], donos: { [g(2)]: 'tico-03' }, fila });
  let r = await m._cgExecutar({ acao: 'fila-adesao-adicionar', alvo: 'tico-05', jids: [g(1)], fase: 'volta', permitePrincipal: true });
  assert.equal(r.ok, true);
  const s = m._fa();
  assert.equal(s.relatorioFinal, false);
  igual(s.atribuicoes.map(a => [a.jid, a.conta]), [[g(1), 'tico-04'], [g(9), 'tico-05']]);
  r = await m._cgExecutar({ acao: 'fila-adesao-adicionar', alvo: 'tico-05', jids: [g(1), g(2)] });
  assert.match(r.detalhe, /1 grupo\(s\) na fila de adesao, 1 ja pendente/);
  igual(s.passos.map(p => [p.tipo, p.jid, p.atribuir, p.fase]), [['add', g(1), null, 'volta'], ['promote', g(1), 'tico-05', 'volta'], ['add', g(2), null, null], ['promote', g(2), 'tico-05', null]]);
  assert.ok(s.passos.every(p => p.permitePrincipal === false && p.estado === 'pendente'));
  assert.equal(s.passos[0].nome, 'Grupo #01');
  assert.equal(new Set(s.passos.map(p => p.id)).size, 4);
  igual(m._faResumo().tetoAlvo, { 'tico-05': 4 });
  igual(m.agendou, [1000]);                                // o 2o manteve o timer do 1o
});
teste('adicionar: nao encurta a pausa em curso; sem timer futuro, agenda', async () => {
  const m = mundo({ censo: [g(1), g(2), g(3), g(4)], fila: { passos: [], proximaEm: new Date(Date.now() + 9e5).toISOString() } });
  const add = (n) => m._cgExecutar({ acao: 'fila-adesao-adicionar', alvo: 'tico-05', jids: [g(n)] });
  await add(1);                                            // proximaEm do disco, sem timer neste processo
  igual(m.agendou, [1000]);
  const daqui = new Date(Date.now() + 30 * 60e3).toISOString();
  m._fa().proximaEm = daqui;
  const r = await add(2);
  igual(m.agendou, [1000]);
  assert.equal(r.dados.proximaEm, daqui);
  m._fa().proximaEm = null; await add(3);
  m._fa().proximaEm = new Date(Date.now() - 1000).toISOString(); await add(4);
  igual(m.agendou, [1000, 1000, 1000]);
});
teste('adicionar: fila pausada segue pausada', async () => {
  const m = mundo({ censo: [g(1)], fila: { passos: [], pausado: true, motivo: 'conta caiu', tetoAlvo: null } });
  const r = await m._cgExecutar({ acao: 'fila-adesao-adicionar', alvo: 'tico-05', jids: [g(1)] });
  assert.match(r.detalhe, /PAUSADA \(conta caiu\)/);
  assert.equal(r.dados.pausado, true);
  assert.equal(m.agendou.length, 0);
});
teste('adicionar: invalidos recusados sem tocar na fila', async () => {
  const m = mundo({ censo: [g(1)] });
  for (const c of [{ alvo: 'principal' }, { jids: [] }, { jids: [g(1), g(1)] }, { jids: [g(8)] }, { jids: Array(61).fill(g(1)) }, { gruposPorDia: 0 },
    { gruposPorDia: 6 }, { gruposPorDia: 1.5 }, { gruposPorDia: '2' }, { fase: 'x'.repeat(41) }]) {
    assert.equal((await m._cgExecutar({ acao: 'fila-adesao-adicionar', alvo: 'tico-05', jids: [g(1)], ...c })).ok, false, JSON.stringify(c));
  }
  const r = await m._cgExecutar({ acao: 'fila-adesao-adicionar', alvo: 'tico-05', jids: [g(8)] });
  assert.ok(r.detalhe.includes(g(8)));
  assert.equal(m._fa().passos.length, 0);
  assert.equal(m.salvou, 0);
});
teste('teto do alvo: 4 acoes com 2 grupos/dia, a 5a espera; sem teto proprio valem 10', async () => {
  const m = mundo({ censo: [g(1), g(2), g(3)], contas: { 'tico-05': {}, 'tico-02': { [g(1)]: 'admin', [g(2)]: 'admin', [g(3)]: 'admin' },
    'tico-03': { [g(1)]: 'admin', [g(2)]: 'admin', [g(3)]: 'admin' }, principal: { [g(1)]: 'admin', [g(2)]: 'admin', [g(3)]: 'admin' } } });
  await m._cgExecutar({ acao: 'fila-adesao-adicionar', alvo: 'tico-05', jids: [g(1), g(2), g(3)], gruposPorDia: 2 });
  const res = [];
  for (const p of m._fa().passos.slice(0, 5)) {
    const r = await m._faExecutar(p, m.retratos);
    res.push(r.estado || r.esperar);
    if (r.estado === 'ok' && p.tipo === 'add') m.entrou(p.jid, 'tico-05');
  }
  igual(res, ['ok', 'ok', 'ok', 'ok', 'a conta tico-05 ja recebeu 4 acoes hoje (teto do alvo)']);
  assert.ok(!m.chamadas.some(x => x.endsWith(':principal')));
  m._fa().tetoAlvo = {};
  assert.equal((await m._faExecutar(m._fa().passos[4], m.retratos)).estado, 'ok');
  m._fa().contagem.porAlvo['tico-05'] = 10;
  assert.match((await m._faExecutar(m._fa().passos[5], m.retratos)).esperar, /ja recebeu 10 acoes/);
  m._fa().tetoAlvo = { 'tico-05': 99 };                     // nunca acima do teto geral
  assert.match((await m._faExecutar(m._fa().passos[5], m.retratos)).esperar, /ja recebeu 10 acoes/);
});
teste('controle: pausar, status, retomar, limpar e op invalida', async () => {
  const m = mundo({ censo: [g(1)], fila: { passos: [{ tipo: 'add', alvo: 'tico-04', jid: g(1), estado: 'ok', detalhe: 'entrou', em: '2026-12-29T12:00:00Z' }] } });
  const op = (o, x = {}) => m._cgExecutar({ acao: 'fila-adesao-controle', op: o, ...x });
  await m._cgExecutar({ acao: 'fila-adesao-adicionar', alvo: 'tico-05', jids: [g(1)] });
  let r = await op('pausar', { motivo: 'teste' });
  assert.equal(r.dados.motivo, 'teste');
  r = await op('status');
  assert.equal(r.dados.pausado, true);
  assert.equal(r.dados.proximos.length, 2);
  assert.equal(r.dados.ultimos[0].detalhe, 'entrou');
  const antes = r.dados.tetoAlvo;
  m._fa().tetoAlvo['tico-05'] = 8;
  igual(antes, { 'tico-05': 4 });                          // resultado gravado nao muda depois
  r = await op('retomar');
  assert.equal(r.dados.pausado, false);
  assert.equal(m.agendou.length, 2);
  r = await op('limpar');
  igual([r.dados.pendentes, r.dados.feitos], [0, 1]);
  assert.equal((await op('apagar')).ok, false);
});

let falhas = 0;
for (const [nome, fn] of casos) {
  try { await fn(); console.log('ok    ' + nome); }
  catch (e) { falhas++; console.error('FALHA ' + nome + '\n      ' + e.message); }
}
console.log(falhas ? falhas + ' falha(s)' : casos.length + ' testes ok');
process.exit(falhas ? 1 : 0);
