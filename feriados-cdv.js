// ── SELO DE FERIADO NAS EMISSOES (CDV) ───────────────────────────────────────
// ESPELHO: mudou aqui, mude em gestor-cdv/feriados-cdv.js (mesma logica, como
// script classico de navegador no objeto global FeriadosCDV).
//
// Regra (decidida em 09/12/2026): quando as datas de uma emissao encaixam num
// feriado nacional prolongado, a mensagem ganha 🏖️ no titulo e um bloco logo
// abaixo dele com o feriado e as datas de ida/volta que encaixam.
//
//   - Bloco de folga: feriado + ponte (terca -> segunda, quinta -> sexta) +
//     fim de semana colado. So conta bloco com 3 dias ou mais.
//   - Perfil curto (nacional e America do Sul: as DUAS pontas no Brasil ou na
//     America do Sul; uma ponta fora, ex.: Buenos Aires - Madrid, = longo,
//     10/12/2026): ida na vespera ou no 1o dia do
//     bloco; volta no ultimo dia ou no dia seguinte.
//   - Demais internacionais (perfil longo) ficam sem selo (decisao do Davi,
//     09/12/2026): viagem internacional longa de 3-4 dias nao faz sentido.
//   - So ida nunca encaixa. Ate 3 feriados por mensagem, do mais proximo.
//
// Modulo de regra pura: sem dependencias e sem I/O. Datas sempre em ISO
// AAAA-MM-DD, com contas em UTC para nao sofrer fuso.

export const TITULO_FERIADO_EMOJI = '🏖️';
export const TITULO_FERIADO_SUFIXO = ' - tem data no feriado!';
export const TITULO_MINIMO_SUFIXO = ' - bateu o mínimo histórico!';
export const TITULO_COMBINADO_SUFIXO = ' - bateu o mínimo histórico e tem data no feriado!';
export const MARCADOR_BLOCO_FERIADO = '🏖️ *FERIADO';

const DIA_MS = 86400000;
const MAX_ENCAIXES = 3;

// ── Datas ISO ────────────────────────────────────────────────────────────────
function isoDe(ano, mes, dia) {
  return new Date(Date.UTC(ano, mes - 1, dia)).toISOString().slice(0, 10);
}
function msDe(iso) {
  const m = String(iso).match(/^(\d{4})-(\d{2})-(\d{2})$/);
  return m ? Date.UTC(+m[1], +m[2] - 1, +m[3]) : NaN;
}
function somaDias(iso, n) {
  return new Date(msDe(iso) + n * DIA_MS).toISOString().slice(0, 10);
}
function diaSemana(iso) {
  return new Date(msDe(iso)).getUTCDay();   // 0 domingo ... 6 sabado
}
function difDias(a, b) {
  return Math.round((msDe(b) - msDe(a)) / DIA_MS);
}
function hojeSP() {
  // America/Sao_Paulo: -03:00 fixo, sem horario de verao.
  return new Date(Date.now() - 3 * 3600000).toISOString().slice(0, 10);
}
function ehISO(s) {
  return typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && !isNaN(msDe(s));
}

// Domingo de Pascoa (algoritmo de Meeus/Butcher, calendario gregoriano).
export function pascoa(ano) {
  const a = ano % 19, b = Math.floor(ano / 100), c = ano % 100;
  const d = Math.floor(b / 4), e = b % 4, f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3), h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4), k = c % 4, l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const mes = Math.floor((h + l - 7 * m + 114) / 31);
  const dia = ((h + l - 7 * m + 114) % 31) + 1;
  return isoDe(ano, mes, dia);
}

// ── Calendario ───────────────────────────────────────────────────────────────
// [id, titulo do bloco, nome em caixa normal, dia/mes fixo OU deslocamento da Pascoa, duracao]
const FERIADOS = [
  ['ano-novo',      'FERIADO DE ANO NOVO',                  'feriado de Ano Novo',                  { fixo: [1, 1] }],
  ['carnaval',      'FERIADO DE CARNAVAL',                  'feriado de Carnaval',                  { pascoa: -48, dias: 2 }],
  ['pascoa',        'FERIADO DA PÁSCOA',                    'feriado da Páscoa',                    { pascoa: -2 }],
  ['tiradentes',    'FERIADO DE TIRADENTES',                'feriado de Tiradentes',                { fixo: [21, 4] }],
  ['trabalho',      'FERIADO DO DIA DO TRABALHO',           'feriado do Dia do Trabalho',           { fixo: [1, 5] }],
  ['corpus-christi','FERIADO DE CORPUS CHRISTI',            'feriado de Corpus Christi',            { pascoa: 60 }],
  ['independencia', 'FERIADO DA INDEPENDÊNCIA',             'feriado da Independência',             { fixo: [7, 9] }],
  ['aparecida',     'FERIADO DE NOSSA SENHORA APARECIDA',   'feriado de Nossa Senhora Aparecida',   { fixo: [12, 10] }],
  ['finados',       'FERIADO DE FINADOS',                   'feriado de Finados',                   { fixo: [2, 11] }],
  ['republica',     'FERIADO DA PROCLAMAÇÃO DA REPÚBLICA',  'feriado da Proclamação da República',  { fixo: [15, 11] }],
  ['consciencia',   'FERIADO DA CONSCIÊNCIA NEGRA',         'feriado da Consciência Negra',         { fixo: [20, 11] }],
  ['natal',         'FERIADO DE NATAL',                     'feriado de Natal',                     { fixo: [25, 12] }],
];

/**
 * Blocos de folga dos feriados nacionais de um ano (todos, inclusive os nao
 * elegiveis). { id, titulo, nome, inicio, fim, dias, elegivel }.
 */
export function blocosDoAno(ano) {
  const p = pascoa(ano);
  const out = [];
  for (const [id, titulo, nome, regra] of FERIADOS) {
    const primeiro = regra.fixo ? isoDe(ano, regra.fixo[1], regra.fixo[0]) : somaDias(p, regra.pascoa);
    const ultimo = somaDias(primeiro, (regra.dias || 1) - 1);
    let F = primeiro, L = ultimo;
    // Ponte
    if (diaSemana(F) === 2) F = somaDias(F, -1);
    if (diaSemana(L) === 4) L = somaDias(L, 1);
    // Fim de semana colado
    if (diaSemana(F) === 1) F = somaDias(F, -2);
    else if (diaSemana(F) === 0) F = somaDias(F, -1);
    if (diaSemana(L) === 5) L = somaDias(L, 2);
    else if (diaSemana(L) === 6) L = somaDias(L, 1);
    const dias = difDias(F, L) + 1;
    out.push({ id: id + '-' + ano, titulo, nome, inicio: F, fim: L, dias, elegivel: dias >= 3 });
  }
  return out;
}

// Blocos elegiveis com a vespera (F-1) a partir de hoje, do ano corrente ate +2.
function blocosFuturos(hoje) {
  const ano = +hoje.slice(0, 4);
  const out = [];
  for (let a = ano; a <= ano + 2; a++) {
    for (const b of blocosDoAno(a)) {
      if (b.elegivel && somaDias(b.inicio, -1) >= hoje) out.push(b);
    }
  }
  return out.sort((x, y) => (x.inicio < y.inicio ? -1 : x.inicio > y.inicio ? 1 : 0));
}

// ── Perfil ───────────────────────────────────────────────────────────────────
function normalizarNome(s) {
  return String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase()
    .replace(/\([^)]*\)/g, ' ').replace(/[^a-z0-9]+/g, ' ').replace(/\s+/g, ' ').trim();
}

// Cidades da America do Sul (fora do Brasil) com as grafias que aparecem nos
// alertas: portugues, espanhol e ingles.
const CIDADES_AMERICA_SUL = new Set([
  'buenos aires', 'bariloche', 'san carlos de bariloche', 'mendoza', 'cordoba', 'cordoba argentina',
  'rosario', 'ushuaia', 'el calafate', 'calafate', 'salta', 'puerto iguazu', 'puerto iguacu',
  'santiago', 'santiago do chile', 'santiago de chile', 'santiago chile',
  'montevideu', 'montevideo', 'punta del este', 'assuncao', 'asuncion',
  'lima', 'cusco', 'cuzco', 'bogota', 'cartagena', 'cartagena das indias', 'cartagena de indias',
  'medellin', 'san andres', 'ilha de san andres', 'isla de san andres',
  'quito', 'guayaquil', 'guaiaquil', 'la paz', 'santa cruz de la sierra', 'caracas',
]);
// Aeroportos dessas cidades (para quando so vier o codigo).
const IATA_AMERICA_SUL = new Set([
  'EZE', 'AEP', 'BUE', 'BRC', 'MDZ', 'COR', 'ROS', 'USH', 'FTE', 'SLA', 'IGR',
  'SCL', 'MVD', 'PDP', 'ASU', 'LIM', 'CUZ', 'BOG', 'CTG', 'MDE', 'ADZ', 'UIO',
  'GYE', 'LPB', 'VVI', 'CCS',
]);

/** A ponta da viagem e uma cidade da America do Sul fora do Brasil? */
export function ehAmericaDoSul(nome, codigo) {
  const cod = String(codigo || '').trim().toUpperCase();
  if (cod && IATA_AMERICA_SUL.has(cod)) return true;
  const k = normalizarNome(nome);
  if (!k) return false;
  if (CIDADES_AMERICA_SUL.has(k)) return true;
  // "Buenos Aires, Argentina" / "Lima - Peru": o nome antes do separador decide.
  const antes = normalizarNome(String(nome).split(/[,\-–\/]/)[0]);
  if (antes && CIDADES_AMERICA_SUL.has(antes)) return true;
  const codigos = String(nome || '').toUpperCase().match(/\b[A-Z]{3}\b/g);
  if (codigos) for (const c of codigos) if (IATA_AMERICA_SUL.has(c)) return true;
  return false;
}

/**
 * 'curto' (nacional e America do Sul) ou 'longo' (demais internacionais).
 * Nacional e America do Sul: as DUAS pontas no Brasil ou na America do Sul;
 * uma ponta fora (ex.: Buenos Aires - Madrid) = longo (10/12/2026).
 * opts.ehBrasil(codigo, nome) — quem chama injeta o localizador de
 * aeroportos brasileiros (no servidor, ufDoLocal de estados-cdv.js; mesma
 * regra de "domestico" das copias por estado). Sem ele, uma ponta
 * sul-americana so conta como curto se a outra tambem for. Na duvida, 'longo'.
 */
export function perfilDaEmissao(d, opts) {
  const x = d || {};
  const tipo = normalizarNome(x.tipoVoo || x.tipo);
  if (tipo === 'nacional' || tipo === 'domestico') return 'curto';
  const ehBrasil = opts && typeof opts.ehBrasil === 'function' ? opts.ehBrasil : null;
  const sulO = ehAmericaDoSul(x.origem, x.origemCodigo);
  const sulD = ehAmericaDoSul(x.destino, x.destinoCodigo);
  const brO = ehBrasil ? !!ehBrasil(x.origemCodigo, x.origem) : false;
  const brD = ehBrasil ? !!ehBrasil(x.destinoCodigo, x.destino) : false;
  if (!sulO && !sulD) {
    // Nenhuma ponta sul-americana fora do Brasil: curto so se as duas forem Brasil.
    return (ehBrasil && brO && brD && tipo !== 'internacional') ? 'curto' : 'longo';
  }
  // Uma ponta na America do Sul: a outra tambem precisa ser regional.
  return ((sulO || brO) && (sulD || brD)) ? 'curto' : 'longo';
}

// ── Encaixe ──────────────────────────────────────────────────────────────────
/**
 * Encaixes das datas numa lista de feriados.
 *   idas, voltas — listas ISO; perfil — 'curto' | 'longo'; hoje — ISO opcional.
 *   So o perfil 'curto' encaixa; 'longo' (demais internacionais) fica sem selo.
 * Devolve ate 3 { id, titulo, inicio, fim, idas, voltas }, do mais proximo.
 */
export function encaixarFeriados(idas, voltas, perfil, hoje) {
  const h = ehISO(hoje) ? hoje : hojeSP();
  const I = [...new Set((idas || []).filter(ehISO))].sort();
  const V = [...new Set((voltas || []).filter(ehISO))].sort();
  if (perfil !== 'curto') return [];
  if (!I.length || !V.length) return [];
  const out = [];
  for (const b of blocosFuturos(h)) {
    const ci = I.filter(x => x === somaDias(b.inicio, -1) || x === b.inicio);
    const cv = V.filter(x => x === b.fim || x === somaDias(b.fim, 1));
    if (ci.length && cv.length) {
      out.push({ id: b.id, titulo: b.titulo, inicio: b.inicio, fim: b.fim, idas: ci, voltas: cv });
      if (out.length >= MAX_ENCAIXES) break;
    }
  }
  return out;
}

function refDate(hoje) {
  return ehISO(hoje) ? new Date(hoje + 'T12:00:00Z') : undefined;
}

/**
 * Encaixes de uma emissao a partir dos dados (datasIda/datasVolta no formato
 * das mensagens). extrairDatasISO(str, refDate) e o leitor de datas de quem
 * chama.
 */
export function encaixesDaEmissao(dados, extrairDatasISO, hoje, opts) {
  const d = dados || {};
  if (typeof extrairDatasISO !== 'function') return [];
  const ref = refDate(hoje);
  const idas = extrairDatasISO(d.datasIda != null ? d.datasIda : d.datas_ida, ref);
  const voltas = extrairDatasISO(d.datasVolta != null ? d.datasVolta : d.datas_volta, ref);
  return encaixarFeriados(idas, voltas, perfilDaEmissao(d, opts), hoje);
}

/** Bloco elegivel cuja janela [F-1 ... L+1] contem a data (ou null). */
export function feriadoDaData(iso, hoje) {
  if (!ehISO(iso)) return null;
  const h = ehISO(hoje) ? hoje : hojeSP();
  const ano = +iso.slice(0, 4);
  for (let a = ano - 1; a <= ano + 1; a++) {
    for (const b of blocosDoAno(a)) {
      if (!b.elegivel) continue;
      if (somaDias(b.fim, 1) < h) continue;   // bloco que ja passou
      if (iso >= somaDias(b.inicio, -1) && iso <= somaDias(b.fim, 1)) {
        return { id: b.id, titulo: b.titulo, nome: b.nome, inicio: b.inicio, fim: b.fim, dias: b.dias };
      }
    }
  }
  return null;
}

// ── Texto ────────────────────────────────────────────────────────────────────
function dd(iso) { return iso.slice(8, 10); }
function mm(iso) { return iso.slice(5, 7); }
function juntarOu(partes) {
  if (partes.length <= 1) return partes.join('');
  return partes.slice(0, -1).join(', ') + ' ou ' + partes[partes.length - 1];
}

/** ['2027-05-26','2027-05-27'] -> '26 ou 27/05'; meses diferentes -> '31/05 ou 01/06'. */
export function formatarListaDatas(lista) {
  const l = [...new Set((lista || []).filter(ehISO))].sort();
  if (!l.length) return '';
  const mesmoMes = l.every(x => x.slice(0, 7) === l[0].slice(0, 7));
  if (mesmoMes) return juntarOu(l.map(dd)) + '/' + mm(l[0]);
  return juntarOu(l.map(x => dd(x) + '/' + mm(x)));
}

/** '27 a 30/05' | '30/10 a 02/11' */
export function formatarIntervalo(inicio, fim) {
  if (inicio.slice(0, 7) === fim.slice(0, 7)) return dd(inicio) + ' a ' + dd(fim) + '/' + mm(fim);
  return dd(inicio) + '/' + mm(inicio) + ' a ' + dd(fim) + '/' + mm(fim);
}

export function blocoFeriadosTexto(encaixes) {
  return (encaixes || []).map(e =>
    TITULO_FERIADO_EMOJI + ' *' + e.titulo + '*\n'
    + 'Ida ' + negritoWa(formatarListaDatas(e.idas)) + ' · Volta ' + negritoWa(formatarListaDatas(e.voltas))
  ).join('\n\n');
}

// Negrito do WhatsApp nas listas de datas do bloco (asterisco colado no texto).
function negritoWa(s) { return s ? '*' + s + '*' : s; }

// ── Titulo ───────────────────────────────────────────────────────────────────
// O titulo e a primeira linha nao vazia, em negrito (*...*). Os dois destaques
// (minimo historico e feriado) se combinam num titulo so:
//   so minimo  -> *🔥 X - bateu o mínimo histórico!*
//   so feriado -> *🏖️ X - tem data no feriado!*
//   os dois    -> *🔥🏖️ X - bateu o mínimo histórico e tem data no feriado!*
// em qualquer ordem de aplicacao.
const RE_EMOJIS_TITULO = /^(?:\s*(?:\u{1F525}|\u{1F3D6}️?))+\s*/u;

function decomporTitulo(t) {
  let s = String(t);
  const neg = s.match(/^\*(.+)\*\s*$/);
  if (neg) s = neg[1];
  const temFogo = s.indexOf('🔥') !== -1;
  const temPraia = s.indexOf('\u{1F3D6}') !== -1;
  s = s.replace(RE_EMOJIS_TITULO, '');
  let min = temFogo, fer = temPraia;
  if (s.endsWith(TITULO_COMBINADO_SUFIXO)) { s = s.slice(0, -TITULO_COMBINADO_SUFIXO.length); min = fer = true; }
  else if (s.endsWith(TITULO_MINIMO_SUFIXO)) { s = s.slice(0, -TITULO_MINIMO_SUFIXO.length); min = true; }
  else if (s.endsWith(TITULO_FERIADO_SUFIXO)) { s = s.slice(0, -TITULO_FERIADO_SUFIXO.length); fer = true; }
  return { negrito: !!neg, base: s, min, fer };
}

function montarTitulo(p) {
  const emo = (p.min ? '🔥' : '') + (p.fer ? TITULO_FERIADO_EMOJI : '');
  const suf = p.min && p.fer ? TITULO_COMBINADO_SUFIXO
            : p.min ? TITULO_MINIMO_SUFIXO
            : p.fer ? TITULO_FERIADO_SUFIXO : '';
  const s = (emo ? emo + ' ' : '') + p.base + suf;
  return p.negrito ? '*' + s + '*' : s;
}

function trocarTitulo(msg, fn) {
  const linhas = String(msg == null ? '' : msg).split('\n');
  let i = 0;
  while (i < linhas.length && !linhas[i].trim()) i++;
  if (i >= linhas.length) return msg;
  const novo = fn(linhas[i]);
  if (novo == null) return msg;
  linhas[i] = novo;
  return linhas.join('\n');
}

/**
 * Destaque de minimo historico, ja combinando com o de feriado. Idempotente:
 * titulo com 🔥 ou com o sufixo de minimo volta intacto.
 */
export function tituloComMinimo(msg) {
  return trocarTitulo(msg, (t) => {
    if (t.indexOf('🔥') !== -1 || t.indexOf(TITULO_MINIMO_SUFIXO) !== -1
        || t.indexOf(TITULO_COMBINADO_SUFIXO) !== -1) return null;
    const p = decomporTitulo(t);
    p.min = true;
    return montarTitulo(p);
  });
}

/** Destaque de feriado no titulo. Idempotente (🏖️ ou sufixo ja presentes). */
export function destacarTituloFeriado(msg) {
  return trocarTitulo(msg, (t) => {
    if (t.indexOf('\u{1F3D6}') !== -1 || t.indexOf(TITULO_FERIADO_SUFIXO) !== -1
        || t.indexOf(TITULO_COMBINADO_SUFIXO) !== -1) return null;
    const p = decomporTitulo(t);
    p.fer = true;
    return montarTitulo(p);
  });
}

/**
 * Destaca o titulo e insere o bloco de feriados logo abaixo dele (uma linha
 * em branco antes e depois). Sem encaixes devolve a mensagem intacta;
 * mensagem que ja tem o bloco nao ganha outro.
 */
export function inserirBlocoFeriados(msg, encaixes) {
  if (!encaixes || !encaixes.length) return msg;
  const base = destacarTituloFeriado(msg);
  if (String(base).indexOf(MARCADOR_BLOCO_FERIADO) !== -1) return base;
  const linhas = String(base == null ? '' : base).split('\n');
  let i = 0;
  while (i < linhas.length && !linhas[i].trim()) i++;
  if (i >= linhas.length) return msg;
  const resto = linhas.slice(i + 1);
  while (resto.length && !resto[0].trim()) resto.shift();
  return linhas.slice(0, i + 1).join('\n') + '\n\n' + blocoFeriadosTexto(encaixes)
    + (resto.length ? '\n\n' + resto.join('\n') : '');
}

/**
 * Alto nivel: calcula perfil + encaixes de `dados` e aplica na mensagem.
 * Devolve { msg, encaixes }.
 */
export function aplicarFeriados(msg, dados, extrairDatasISO, hoje, opts) {
  const encaixes = encaixesDaEmissao(dados, extrairDatasISO, hoje, opts);
  return { msg: inserirBlocoFeriados(msg, encaixes), encaixes };
}
