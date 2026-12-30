// ── REGRA "SO BRASIL" NOS GRUPOS DO TICA PROMOS (29/12/2026) ─────────────────
// Logica pura do Shield para telefone de fora do Brasil: DDI, nome do pais,
// textos dos avisos ao operador e espera entre tentativas de remocao. Sem rede e
// sem importar o server.js (teste: scripts/teste-ddi-estrangeiro.mjs).
//
// So vale para TELEFONE. O LID (...@lid) e um numero opaco que pode comecar com
// qualquer digito: quem chama nunca passa LID para ca.

const DDI_BRASIL = '55';

// Codigos de pais de 2 digitos da UIT. '1' e '7' tem 1 digito; o resto, 3.
const DDIS_2 = new Set(['20', '27', '30', '31', '32', '33', '34', '36', '39', '40', '41',
  '43', '44', '45', '46', '47', '48', '49', '51', '52', '53', '54', '55', '56', '57', '58',
  '60', '61', '62', '63', '64', '65', '66', '81', '82', '84', '86',
  '90', '91', '92', '93', '94', '95', '98']);

const PAISES = {
  1: 'EUA/Canadá', 7: 'Rússia/Cazaquistão', 27: 'África do Sul', 33: 'França', 34: 'Espanha',
  39: 'Itália', 41: 'Suíça', 44: 'Reino Unido', 47: 'Noruega', 49: 'Alemanha', 51: 'Peru',
  52: 'México', 53: 'Cuba', 54: 'Argentina', 56: 'Chile', 57: 'Colômbia', 58: 'Venezuela',
  61: 'Austrália', 62: 'Indonésia', 63: 'Filipinas', 81: 'Japão', 86: 'China', 90: 'Turquia',
  91: 'Índia', 92: 'Paquistão', 212: 'Marrocos', 234: 'Nigéria', 244: 'Angola', 258: 'Moçambique',
  351: 'Portugal', 353: 'Irlanda', 380: 'Ucrânia', 591: 'Bolívia', 593: 'Equador', 595: 'Paraguai',
  598: 'Uruguai', 971: 'Emirados Árabes', 972: 'Israel',
};

const MIN = 60e3;
const HORA = 60 * MIN;

/** DDI do telefone (com DDI, em qualquer formatacao); null se nao parece telefone. */
export function ddiDoTelefone(tel) {
  const d = String(tel ?? '').replace(/\D/g, '');
  if (d.length < 8 || d.length > 15) return null;
  if (d[0] === '1' || d[0] === '7') return d[0];
  const dois = d.slice(0, 2);
  return DDIS_2.has(dois) ? dois : d.slice(0, 3);
}

/** true quando o telefone tem DDI legivel e ele nao e o do Brasil. */
export function ehEstrangeiro(tel) {
  const ddi = ddiDoTelefone(tel);
  return ddi !== null && ddi !== DDI_BRASIL;
}

export function paisDoDdi(ddi) {
  return PAISES[String(ddi ?? '')] || '';
}

function numeroComPais(tel) {
  const pais = paisDoDdi(ddiDoTelefone(tel));
  return '+' + String(tel ?? '').replace(/\D/g, '') + (pais ? ' (' + pais + ')' : '');
}

/** "12 min", "3 h", "3 h 20 min", "2 dias". */
export function tempoDecorrido(ms) {
  const min = Math.max(1, Math.round((Number(ms) || 0) / MIN));
  if (min < 60) return min + ' min';
  const h = Math.floor(min / 60), resto = min % 60;
  if (h < 48) return h + ' h' + (resto ? ' ' + resto + ' min' : '');
  return Math.floor(h / 24) + ' dias';
}

/** Aviso ao operador: um estrangeiro entrou (ou foi achado na varredura). */
export function textoAvisoEstrangeiro({ tel, grupo, removido, detalhe, novaTentativa, viaVarredura } = {}) {
  const linhas = removido
    ? ['🛡 *Número estrangeiro ' + (viaVarredura ? 'encontrado na conferência' : 'entrou') + ' e foi removido*']
    : ['🚨 *Número estrangeiro no grupo: remova manualmente*'];
  linhas.push('', 'Grupo: ' + (grupo || '?'), 'Número: ' + numeroComPais(tel));
  if (!removido) linhas.push('Situação: ' + (viaVarredura ? 'encontrado na conferência dos grupos' : 'entrou agora'));
  linhas.push('Resultado: ' + (detalhe || (removido ? 'removido' : 'não consegui remover')));
  if (!removido && novaTentativa) {
    linhas.push('', 'O sistema segue tentando a cada 5 minutos e avisa aqui quando conseguir.');
  }
  return linhas.join('\n');
}

/** Fim da espera: a nova tentativa removeu, ou a pessoa ja nao estava la. */
export function textoEstrangeiroResolvido({ tel, grupo, jaNaoEstava, esperaMs } = {}) {
  return [jaNaoEstava ? '✅ *Número estrangeiro já não está no grupo*' : '✅ *Número estrangeiro agora foi removido*', '',
    'Grupo: ' + (grupo || '?'), 'Número: ' + numeroComPais(tel),
    jaNaoEstava
      ? 'Resultado: já não estava no grupo, provavelmente removido à mão. O primeiro aviso foi há ' + tempoDecorrido(esperaMs) + '.'
      : 'Resultado: removido ' + tempoDecorrido(esperaMs) + ' depois do primeiro aviso.'].join('\n');
}

/** Lembrete de quem continua no grupo apesar das tentativas. */
export function textoLembreteEstrangeiro({ tel, grupo, detalhe, esperaMs } = {}) {
  return ['🚨 *Número estrangeiro ainda no grupo: remova manualmente*', '',
    'Grupo: ' + (grupo || '?'), 'Número: ' + numeroComPais(tel),
    'Há quanto tempo: ' + tempoDecorrido(esperaMs),
    'Última tentativa: ' + (detalhe || 'não consegui remover'), '',
    'O sistema segue tentando e avisa aqui quando conseguir.'].join('\n');
}

/**
 * Quando tentar de novo (epoch ms). Sem conta para executar: sempre em 5 min.
 * Outra falha: 5 min nas 3 primeiras, depois 1 h. `tentativas` = falhas ate aqui.
 */
export function proximaTentativa({ semExecutor = false, tentativas = 0, agora = Date.now() } = {}) {
  return agora + (semExecutor || tentativas <= 3 ? 5 * MIN : HORA);
}
