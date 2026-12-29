// Teste sem rede: node scripts/teste-entrada-massa.mjs
import assert from 'node:assert/strict';
import { configEntradaMassa, criarDetector, julgar, textoAlarme } from '../entrada-massa.js';

const MIN = 60000, T0 = Date.parse('2026-12-29T15:00:00-03:00');
const G = 'grupo-a@g.us';
const novo = () => criarDetector({ n: 10, janelaMs: 5 * MIN });
const casos = [];
const teste = (nome, fn) => casos.push([nome, fn]);

teste('9 em 5 min nao dispara, a 10a dispara', () => {
  const d = novo();
  for (let i = 0; i < 9; i++) assert.equal(d.registrar(G, ['p' + i], T0 + i * 30000), false);
  assert.equal(d.registrar(G, ['p9'], T0 + 9 * 30000), true);
  const r = d.resumo(G, T0 + 9 * 30000);
  assert.deepEqual([r.total, r.inicioMs, r.fimMs], [10, T0, T0 + 9 * 30000]);
});
teste('mesma pessoa repetida conta uma vez (inclusive LID x telefone)', () => {
  const d = novo();
  for (let i = 0; i < 30; i++) assert.equal(d.registrar(G, ['x'], T0 + i * 1000), false);
  d.registrar(G, ['lid1', 'tel1'], T0 + 40000);
  d.registrar(G, ['tel1'], T0 + 41000);
  assert.equal(d.resumo(G, T0 + 42000).total, 2);
});
teste('10 espalhadas em 20 min nao disparam', () => {
  const d = novo();
  for (let i = 0; i < 10; i++) assert.equal(d.registrar(G, ['p' + i], T0 + i * 2 * MIN), false);
});
teste('grupos diferentes nao se somam', () => {
  const d = novo();
  for (let i = 0; i < 9; i++) { d.registrar(G, ['p' + i], T0); assert.equal(d.registrar('b@g.us', ['p' + i], T0), false); }
});
teste('resumo desde o inicio da rajada inclui os 20 s seguintes', () => {
  const d = novo();
  for (let i = 0; i < 10; i++) d.registrar(G, ['p' + i], T0 + i * 33000);          // 0 a 4:57
  for (let i = 10; i < 14; i++) d.registrar(G, ['p' + i], T0 + 5 * MIN + i * 1000);
  const agora = T0 + 297000 + 20000;
  assert.equal(d.resumo(G, agora, T0).total, 14);
  assert.ok(d.resumo(G, agora).total < 14);
});
teste('gruposComMovimento conta grupos com o minimo na mesma janela', () => {
  const d = novo();
  for (const [g, q] of [['a', 6], ['b', 6], ['c', 7], ['d', 5]]) for (let i = 0; i < q; i++) d.registrar(g, ['p' + i], T0);
  assert.equal(d.gruposComMovimento(6, T0), 3);
  assert.equal(d.gruposComMovimento(6, T0 + 6 * MIN), 0);
});
teste('poda por tempo e por tamanho', () => {
  const d = novo();
  for (let i = 0; i < 5000; i++) d.registrar(G, ['p' + i], T0);
  assert.ok(d.guardadas() <= 2001);
  for (const g of ['x', 'y']) d.registrar(g, ['p'], T0);
  d.gruposComMovimento(1, T0 + 60 * MIN);
  assert.equal(d.guardadas(), 0);
});

const j = (o) => { const r = julgar(o); assert.ok(r.motivo); return [r.alarme, r.pausar, r.trocar]; };
teste('julgar: todos os ramos e casos reais', () => {
  assert.deepEqual(j({ total: 13, cliques: 2, gruposJuntos: 1, reconexaoRecente: false }), [true, true, true]);
  assert.deepEqual(j({ total: 14, cliques: 14, gruposJuntos: 1, reconexaoRecente: false }), [false, false, false]);
  assert.deepEqual(j({ total: 12, cliques: 0, gruposJuntos: 4, reconexaoRecente: true }), [false, false, false]);
  assert.deepEqual(j({ total: 12, cliques: 0, gruposJuntos: 4, reconexaoRecente: false }), [true, false, true]);
  assert.deepEqual(j({ total: 12, cliques: null, gruposJuntos: 4, reconexaoRecente: false }), [true, false, false]);
  assert.deepEqual(j({ total: 12, cliques: 0, gruposJuntos: 1, reconexaoRecente: true }), [true, false, false]);
  assert.deepEqual(j({ total: 12, cliques: null, gruposJuntos: 1, reconexaoRecente: false }), [true, false, false]);
  assert.deepEqual(j({ total: 12, cliques: 6, gruposJuntos: 1, reconexaoRecente: false }), [false, false, false]);   // metade exata
  assert.deepEqual(j({ total: 13, cliques: 6, gruposJuntos: 1, reconexaoRecente: false }), [true, true, true]);
  assert.deepEqual(j({ total: 12, cliques: 0, gruposJuntos: 2, reconexaoRecente: false }), [true, true, true]);
});
teste('texto: cada desfecho da troca do link e a recomendacao certa', () => {
  const t = (troca) => textoAlarme({ grupo: 'G', total: 12, inicioMs: T0, fimMs: T0 + MIN, cliques: 0, pausa: { tipo: 'unico' }, troca });
  const pede = /e redefina o link de convite/;
  assert.match(t({ tipo: 'trocado' }), /Redefini o link de convite: o antigo parou de funcionar\./);
  assert.match(t({ tipo: 'falhou', motivo: 'motivo y' }), /Tentei redefinir o link e não consegui: motivo y\. Faça pelo WhatsApp agora\./);
  assert.match(t({ tipo: 'andamento' }), /em andamento/);
  assert.match(t({ tipo: 'incerto' }), /não confirmou/);
  assert.match(t({ tipo: 'recente', min: 12 }), /há 12 min/);
  assert.match(t({ tipo: 'nao', motivo: 'motivo z' }), /Não redefini o link de convite: motivo z\./);
  for (const tipo of ['trocado', 'incerto', 'recente', 'andamento', 'falhou']) assert.doesNotMatch(t({ tipo }), pede);
  for (const tipo of ['nao', 'desligada']) assert.match(t({ tipo }), pede);
  for (const tipo of ['trocado', 'falhou', 'nao']) assert.match(t({ tipo }), /ligue \*Aprovar novos participantes\*/);
});

const tel = (prefixo, q, tam) => Array.from({ length: q }, (_, i) => prefixo + String(i).padStart(tam - prefixo.length, '9'));
const telefones = [...tel('5531', 5, 13), ...tel('5511', 3, 13), ...tel('5521', 2, 12), ...tel('5585', 1, 13),
  ...tel('57', 2, 12), ...tel('351', 1, 12), ...tel('1', 1, 11)];
const base = { grupo: 'Grupo Teste', total: 15, inicioMs: T0, fimMs: T0 + 4 * MIN, cliques: 2, telefones };
teste('texto: titulo, contagens, DDDs e DDIs certos, sem telefone', () => {
  const t = textoAlarme({ ...base, pausa: { tipo: 'pausado', ate: '2026-12-29T19:30:00Z' } });
  assert.ok(t.startsWith('🚨 *Entrada em massa — Grupo Teste*'));
  assert.match(t, /15 pessoas\* em 4 minutos/);
  assert.match(t, /mandou 2 cliques/);
  assert.match(t, /DDDs mais comuns: 31 \(5\), 11 \(3\), 21 \(2\)\./);
  assert.match(t, /De fora do Brasil: \+57 \(2\), \+1 \(1\), \+351 \(1\)\./);
  assert.match(t, /rodízio até 16:30/);
  assert.match(t, /ligue \*Aprovar novos participantes\*/);
  assert.doesNotMatch(t, /\d{5,}/);
  for (const n of telefones) assert.ok(!t.includes(n));
});
teste('texto: cliques desconhecidos e cada desfecho da pausa', () => {
  const t = (pausa, o = {}) => textoAlarme({ ...base, ...o, pausa });
  assert.match(t({ tipo: 'nao', motivo: 'motivo x' }, { cliques: null }), /Não consegui ler os cliques[\s\S]*Não tirei do rodízio: motivo x\./);
  assert.match(t({ tipo: 'unico' }), /único grupo do link/);
  assert.match(t({ tipo: 'fora' }), /já está fora do rodízio/);
  assert.match(t({ tipo: 'falhou' }), /não consegui/);
  assert.match(t({ tipo: 'desligada' }), /desligada/);
  assert.doesNotMatch(t({ tipo: 'nao' }, { telefones: [] }), /DDDs|fora do Brasil/);
});
teste('config: padroes, desligar e minimos', () => {
  assert.deepEqual(configEntradaMassa({}), { ligado: true, n: 10, janelaMs: 5 * MIN, pausaMin: 60 });
  assert.deepEqual(configEntradaMassa({ ENTRADA_MASSA: '0', ENTRADA_MASSA_N: '0', ENTRADA_MASSA_MIN: '-3', ENTRADA_MASSA_PAUSA_MIN: '0' }),
    { ligado: false, n: 3, janelaMs: MIN, pausaMin: 0 });
  assert.equal(configEntradaMassa({ ENTRADA_MASSA_N: 'abc' }).n, 10);
});

let falhas = 0;
for (const [nome, fn] of casos) {
  try { fn(); console.log('ok    ' + nome); }
  catch (e) { falhas++; console.error('FALHA ' + nome + '\n      ' + e.message); }
}
console.log(falhas ? falhas + ' falha(s)' : casos.length + ' testes ok');
process.exit(falhas ? 1 : 0);
