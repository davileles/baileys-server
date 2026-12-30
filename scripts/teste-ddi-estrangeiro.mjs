// Teste do modulo ddi-estrangeiro.js (sem rede): node scripts/teste-ddi-estrangeiro.mjs
// Todos os numeros abaixo sao ficticios.
import assert from 'node:assert/strict';
import {
  ddiDoTelefone, ehEstrangeiro, paisDoDdi, tempoDecorrido, proximaTentativa,
  textoAvisoEstrangeiro, textoEstrangeiroResolvido, textoLembreteEstrangeiro,
} from '../ddi-estrangeiro.js';

let n = 0;
const caso = (nome, fn) => { fn(); n++; console.log('ok - ' + nome); };

caso('Brasil com 12 e 13 digitos nao e estrangeiro', () => {
  for (const t of ['553100000000', '5531900000000', '+55 (31) 90000-0000']) {
    assert.equal(ddiDoTelefone(t), '55');
    assert.equal(ehEstrangeiro(t), false);
  }
});
caso('DDI de 1, 2 e 3 digitos', () => {
  for (const [t, ddi, pais] of [
    ['12025550100', '1', 'EUA/Canadá'], ['351900000000', '351', 'Portugal'], ['59170000000', '591', 'Bolívia'],
    ['573000000000', '57', 'Colômbia'], ['8613000000000', '86', 'China'], ['79000000000', '7', 'Rússia/Cazaquistão'],
  ]) {
    assert.equal(ddiDoTelefone(t), ddi);
    assert.equal(ehEstrangeiro(t), true);
    assert.equal(paisDoDdi(ddi), pais);
  }
});
caso('numero curto de 10 digitos (+47)', () => {
  assert.equal(ddiDoTelefone('4740000000'), '47');
  assert.equal(ehEstrangeiro('4740000000'), true);
});
caso('lixo, vazio e tamanho fora da faixa', () => {
  for (const t of [null, undefined, '', 'abc', '1234567', '1234567890123456', {}]) {
    assert.equal(ddiDoTelefone(t), null);
    assert.equal(ehEstrangeiro(t), false);
  }
  assert.equal(paisDoDdi('999'), '');
  assert.equal(paisDoDdi(null), '');
});
caso('aviso de quem entrou e foi removido', () => {
  const t = textoAvisoEstrangeiro({ tel: '573000000000', grupo: 'Grupo Teste', removido: true, detalhe: 'removido por tico-99' });
  assert.match(t, /^🛡 \*Número estrangeiro entrou e foi removido\*/);
  assert.match(t, /Grupo: Grupo Teste/);
  assert.match(t, /Número: \+573000000000 \(Colômbia\)/);
  assert.match(t, /Resultado: removido por tico-99/);
  assert.doesNotMatch(t, /5 minutos/);
});
caso('aviso de falha, com e sem nova tentativa', () => {
  const base = { tel: '351900000000', grupo: 'Grupo Teste', removido: false, detalhe: 'nenhum tico conectado' };
  const t = textoAvisoEstrangeiro({ ...base, novaTentativa: true });
  assert.match(t, /^🚨 \*Número estrangeiro no grupo: remova manualmente\*/);
  assert.match(t, /Resultado: nenhum tico conectado/);
  assert.match(t, /a cada 5 minutos e avisa aqui quando conseguir/);
  assert.doesNotMatch(textoAvisoEstrangeiro(base), /5 minutos/);
});
caso('aviso vindo da varredura', () => {
  const t = textoAvisoEstrangeiro({ tel: '4740000000', grupo: 'G', removido: true, viaVarredura: true });
  assert.match(t, /encontrado na conferência e foi removido/);
  assert.doesNotMatch(t, /entrou/);
  assert.match(textoAvisoEstrangeiro({ tel: '4740000000', grupo: 'G', removido: false, viaVarredura: true }), /encontrado na conferência/);
});
caso('desfecho e lembrete', () => {
  assert.match(textoEstrangeiroResolvido({ tel: '573000000000', grupo: 'G', esperaMs: 22 * 3600e3 }), /agora foi removido[\s\S]*removido 22 h depois/);
  assert.match(textoEstrangeiroResolvido({ tel: '573000000000', grupo: 'G', jaNaoEstava: true, esperaMs: 60e3 }), /já não estava no grupo, provavelmente removido à mão/);
  assert.match(textoLembreteEstrangeiro({ tel: '573000000000', grupo: 'G', detalhe: 'x', esperaMs: 6 * 3600e3 }), /ainda no grupo[\s\S]*6 h[\s\S]*Última tentativa: x/);
  assert.equal(tempoDecorrido(200 * 60e3), '3 h 20 min');
  assert.equal(tempoDecorrido(72 * 3600e3), '3 dias');
});
caso('proximaTentativa', () => {
  const agora = 1_000_000;
  assert.equal(proximaTentativa({ semExecutor: true, tentativas: 50, agora }), agora + 300e3);
  for (const t of [1, 2, 3]) assert.equal(proximaTentativa({ tentativas: t, agora }), agora + 300e3);
  assert.equal(proximaTentativa({ tentativas: 4, agora }), agora + 3600e3);
});
console.log(n + ' casos, tudo certo');
