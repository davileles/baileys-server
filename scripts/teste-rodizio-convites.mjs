// Teste sem rede: node scripts/teste-rodizio-convites.mjs
import assert from 'node:assert/strict';
import { configRodizio, novoEstado, normalizarEstado, maisRecente, semear, ordenar, garantirPlano, itemDevido, rodarItem,
  registrarTroca, trocadoHaPouco, urgentesDeHoje, contarUrgente, diasParado, classificarErro, SEMENTE_EM } from '../rodizio-convites.js';

const sp = (s) => Date.parse(s + '-03:00');
const T = sp('2026-12-30T04:00:00');
const g = (jid, nome = jid) => ({ jid, nome });
const copia = (e) => normalizarEstado(JSON.parse(JSON.stringify(e)), T);
const casos = [];
const teste = (nome, fn) => casos.push([nome, fn]);

teste('config: padroes, limites e desligar', () => {
  assert.deepEqual(configRodizio({}), { diario: true, urgente: true, porDia: 1 });
  assert.deepEqual(configRodizio({ CONVITE_RODIZIO: '0', CONVITE_TROCA_MASSA: '0', CONVITE_RODIZIO_POR_DIA: '9' }), { diario: false, urgente: false, porDia: 3 });
  assert.equal(configRodizio({ CONVITE_RODIZIO_POR_DIA: 'abc' }).porDia, 1);
  assert.equal(configRodizio({ CONVITE_RODIZIO_POR_DIA: '0' }).porDia, 1);
});
teste('ordem: sem registro primeiro, depois a mais antiga, empate por nome', () => {
  const e = novoEstado(T);
  registrarTroca(e, { jid: 'c', nome: 'C' }, T - 1000);
  registrarTroca(e, { jid: 'd', nome: 'D' }, T - 9000);
  assert.deepEqual(ordenar(e, [g('c'), g('b', 'Beta'), g('d'), g('a', 'Alfa')]).map(x => x.jid), ['a', 'b', 'd', 'c']);
});
teste('semente: so #01 a #11, uma vez, sem apagar troca real', () => {
  const e = novoEstado(T);
  registrarTroca(e, { jid: 'g3', nome: 'Grupo #03' }, T);
  const grupos = [g('g1', 'Grupo #01'), g('g3', 'Grupo #03'), g('n11', 'Nicho #11'), g('g12', 'Grupo #12'), g('g21', 'Grupo #21'), g('g111', 'Grupo #111')];
  assert.equal(semear(e, [...grupos, g('x', null)].map(x => ({ ...x, nome: x.jid === 'x' ? null : x.nome })), T), 2);
  assert.equal(e.semeado, false);                       // faltava o nome de um
  semear(e, grupos, T);
  assert.equal(e.semeado, true);
  assert.equal(e.ultimas.g1.em, SEMENTE_EM);
  assert.equal(e.ultimas.n11.em, SEMENTE_EM);
  assert.equal(e.ultimas.g3.origem, 'diario');
  assert.ok(!e.ultimas.g12 && !e.ultimas.g21 && !e.ultimas.g111);
  assert.equal(semear(e, [g('novo', 'Novo #02')], T), 0);
  assert.equal(ordenar(e, grupos)[0].jid, 'g111');      // sem registro, por nome
  assert.equal(trocadoHaPouco(e, 'g1', Date.parse(SEMENTE_EM) + 60000), null);   // semente nao trava a urgente
});
teste('janela: sorteio 05:00-06:30, recupera ate 08:00, depois pula', () => {
  for (const r of [0, 0.5, 0.999]) {
    const e = novoEstado(T); garantirPlano(e, T, 1, () => r);
    assert.ok(e.plano.itens[0].minuto >= 300 && e.plano.itens[0].minuto < 390);
  }
  const e = novoEstado(T); garantirPlano(e, T, 1, () => 0.5);   // 05:45
  assert.equal(itemDevido(e, sp('2026-12-30T05:44:00')), null);
  assert.ok(itemDevido(e, sp('2026-12-30T05:45:00')));
  assert.ok(itemDevido(e, sp('2026-12-30T07:59:00')));
  assert.equal(itemDevido(e, sp('2026-12-30T08:00:00')), null);
  assert.equal(garantirPlano(e, sp('2026-12-30T23:59:00'), 1), false);
  assert.equal(garantirPlano(e, sp('2026-12-31T00:01:00'), 1), true);
});
teste('um por dia: redeploy durante ou depois da troca nao repete', async () => {
  const e = novoEstado(T); garantirPlano(e, T, 1, () => 0);
  const agora = sp('2026-12-30T05:10:00');
  let disco = null, noMeio = null, n = 0;
  const salvar = () => { disco = copia(e); return true; };
  const r = await rodarItem({ estado: e, item: itemDevido(e, agora), grupos: [g('a'), g('b')], salvar, agora: () => agora,
    trocar: async (x) => { n++; noMeio = disco; registrarTroca(e, { jid: x.jid, nome: x.nome }, agora); return { ok: true }; } });
  assert.deepEqual([r.ok, n], [true, 1]);
  for (const d of [noMeio, disco]) {
    assert.equal(garantirPlano(d, agora + 60000, 1), false);
    assert.equal(itemDevido(d, agora + 60000), null);
  }
  assert.equal(maisRecente({ atualizadoEm: '2026-12-30T08:00:00Z', x: 1 }, { atualizadoEm: '2026-12-30T07:00:00Z' }).x, 1);
  assert.equal(maisRecente(null, null), null);
});
teste('sem gravar o estado nao age', async () => {
  const e = novoEstado(T); garantirPlano(e, T, 1, () => 0);
  const r = await rodarItem({ estado: e, item: e.plano.itens[0], grupos: [g('a')], salvar: () => false, trocar: () => assert.fail('agiu') });
  assert.equal(r.ok, false);
  assert.equal(e.plano.itens[0].estado, 'pendente');
});
teste('falha vai para o fim da fila, ate 3 grupos; parar interrompe', async () => {
  const agora = sp('2026-12-30T05:10:00');
  const roda = async (resp) => {
    const e = novoEstado(T); garantirPlano(e, T, 1, () => 0);
    const vistos = [];
    await rodarItem({ estado: e, item: e.plano.itens[0], grupos: ['a', 'b', 'c', 'd'].map(x => g(x)), salvar: () => true,
      agora: () => agora, trocar: async (x) => { vistos.push(x.jid); return resp(x.jid); } });
    return { e, vistos };
  };
  const ruim = await roda(() => ({ ok: false, falhou: true }));
  assert.deepEqual(ruim.vistos, ['a', 'b', 'c']);
  assert.equal(ruim.e.plano.itens[0].estado, 'falhou');
  assert.equal(ordenar(ruim.e, ['a', 'b', 'c', 'd'].map(x => g(x)))[0].jid, 'd');
  assert.deepEqual((await roda(j => ({ ok: j === 'b', falhou: true }))).vistos, ['a', 'b']);
  assert.deepEqual((await roda(() => ({ ok: false, parar: true }))).vistos, ['a']);
});
teste('suspenso fora da lista nunca e escolhido e volta na vez certa', () => {
  const e = novoEstado(T), todos = [g('a'), g('susp'), g('z')];
  registrarTroca(e, { jid: 'a', nome: 'a' }, T); registrarTroca(e, { jid: 'z', nome: 'z' }, T + 1);
  assert.deepEqual(ordenar(e, todos.filter(x => x.jid !== 'susp')).map(x => x.jid), ['a', 'z']);
  assert.equal(ordenar(e, todos)[0].jid, 'susp');
});
teste('trava de 60 min e tetos da urgente viram no dia', () => {
  const e = novoEstado(T);
  registrarTroca(e, { jid: 'a', nome: 'a', urgente: true }, T);
  assert.equal(trocadoHaPouco(e, 'a', T + 59 * 60000), 59);
  assert.equal(trocadoHaPouco(e, 'a', T + 60 * 60000), null);
  contarUrgente(e, 'tico-02', T); contarUrgente(e, 'tico-02', T);
  assert.deepEqual([urgentesDeHoje(e, T).total, e.urgentes.porConta['tico-02']], [2, 2]);
  assert.equal(urgentesDeHoje(e, T + 86400000).total, 0);
});
teste('3 dias sem troca alerta uma vez; pausa e retomada nao', () => {
  const e = novoEstado(sp('2026-12-30T04:00:00'));
  assert.equal(diasParado(e, sp('2027-01-01T20:00:00')), null);
  assert.equal(diasParado(e, sp('2027-01-02T07:59:00')), null);
  assert.equal(diasParado(e, sp('2027-01-02T08:00:00')), 3);
  e.alertaSemTroca = '2027-01-02';
  assert.equal(diasParado(e, sp('2027-01-03T09:00:00')), null);
  assert.equal(diasParado(e, sp('2027-01-05T09:00:00')), 6);
  assert.equal(diasParado({ ...e, pausado: true }, sp('2027-01-05T09:00:00')), null);
  assert.equal(diasParado({ ...e, contarDesde: '2027-01-05T12:00:00Z' }, sp('2027-01-05T10:00:00')), null);
});
teste('erro: permissao, limite, recusado e incerto', () => {
  const c = (m, data) => classificarErro(Object.assign(new Error(m), { data }));
  assert.equal(c('forbidden', 403), 'permissao');
  assert.equal(c('not-authorized'), 'permissao');
  assert.equal(c('rate-overlimit', 429), 'limite');
  assert.equal(c('item-not-found', 404), 'recusado');
  assert.equal(c('growth-locked'), 'recusado');
  assert.equal(c('Timed Out'), 'incerto');
  assert.equal(c('Connection Closed'), 'incerto');
  assert.equal(c('internal-server-error', 500), 'incerto');
});

let falhas = 0;
for (const [nome, fn] of casos) {
  try { await fn(); console.log('ok    ' + nome); }
  catch (e) { falhas++; console.error('FALHA ' + nome + '\n      ' + e.message); }
}
console.log(falhas ? falhas + ' falha(s)' : casos.length + ' testes ok');
process.exit(falhas ? 1 : 0);
