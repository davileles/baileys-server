// ═══════════════════════════════════════════════════════════════════════════
// nicho-cafe.js — Nicho "Cafe" de teste (18/12/2026, decisao do Davi)
//
// 203 produtos de cafe da Amazon (nicho-cafe.json) entram na vitrine curados
// com nicho 'cafe' e passam a ter a serie de preco vigiada pelo monitor. Queda
// sai SO nos destinos das trilhas de categoria 'cafe' (grupo de teste do Davi,
// criado no painel): nunca no geral nem em outro nicho. Sem trilha 'cafe' com
// destino, nada sai (NICHOS_SEM_GERAL em monitor-precos.js).
//
// A categoria 'cafe' entra na taxonomia com TODAS as listas vazias: o
// classificador nunca escolhe 'cafe' sozinho (porTrilha pula categoria sem
// segmentosAmazon; porTitulo so casa keyword/marca/keywordsFortes). Cafe e
// capsula capturados de outras fontes seguem indo para Bebidas.
//
// Calibragem UNICA no boot (mesmo padrao de CALIBRAGEM_REGRAS): as rotas do
// painel exigem login e o JSON do repo de dados e sobrescrito pelo disco. O
// marcador fica em monitor_precos_config.json (calibragemCafe). Idempotente.
//
// Sem import de modulo pesado de proposito: as dependencias vem por parametro
// (server.js injeta as reais; o teste injeta stubs em memoria).
// ═══════════════════════════════════════════════════════════════════════════

import { readFileSync } from 'fs';

export const CALIBRAGEM_CAFE = '2026-12-18';
export const NICHO_CAFE = 'cafe';
export const ETIQUETA_CAFE = 'cafe-teste';

// Mesmo formato que o POST /tsp/categorias grava, tudo vazio.
const CATEGORIA_CAFE = {
  nome: 'Café', emoji: '☕', prioridade: 0,
  segmentosAmazon: [], segmentosBloqueio: [], marcas: [], keywords: [], bloqueio: [],
};
const REGRA_CAFE = { quedaMinPct: 12, quedaMinReais: 3, precoMin: 5, reenvioMinDias: 10 };
const COTA_CAFE = 8;

const RE_ASIN = /^B[A-Z0-9]{9}$/;
let _lista = null;

/** Lista de produtos do nicho (nicho-cafe.json, ao lado deste modulo). */
export function listaCafe() {
  if (_lista) return _lista;
  const bruto = JSON.parse(readFileSync(new URL('./nicho-cafe.json', import.meta.url), 'utf-8'));
  const vistos = new Set();
  _lista = (Array.isArray(bruto) ? bruto : []).filter(p => {
    const a = String(p?.asin || '').trim().toUpperCase();
    if (!RE_ASIN.test(a) || vistos.has(a)) return false;
    vistos.add(a);
    return true;
  }).map(p => ({ asin: String(p.asin).trim().toUpperCase(), nome: String(p.nome || '').trim().slice(0, 200) }));
  return _lista;
}

let _ultimo = null;
export function ultimaCalibragemCafe() { return _ultimo; }

/**
 * deps: { categoriasConfig, salvarCategorias, itemVitrine, salvarItemVitrine,
 *         totalVitrine, configMonitorPrecos, salvarConfigMonitorPrecos,
 *         lista?, log?, pausa? }
 * Nunca lanca: erro vira { ok:false, erro } e o marcador nao e gravado (tenta
 * de novo no proximo boot ou /sync/pull).
 */
export async function aplicarCalibragemCafe(deps, { forcar = false } = {}) {
  const log = deps.log || console.log;
  try {
    const cfg = deps.configMonitorPrecos();
    if (!forcar && cfg?.calibragemCafe === CALIBRAGEM_CAFE) {
      return (_ultimo = { ok: true, jaAplicada: true, calibragem: CALIBRAGEM_CAFE });
    }
    // Guardas contra estado nao carregado: gravar categoria ou vitrine em cima
    // de memoria vazia subiria para o GitHub um arquivo sem o resto.
    const taxo = deps.categoriasConfig() || {};
    const nCats = Object.keys(taxo.categorias || {}).length;
    if (!nCats) {
      log('[CAFE] Calibragem ' + CALIBRAGEM_CAFE + ' adiada: taxonomia vazia (categorias ainda nao carregadas).');
      return (_ultimo = { ok: false, adiada: true, motivo: 'taxonomia vazia' });
    }
    if (!(Number(deps.totalVitrine()) > 0)) {
      log('[CAFE] Calibragem ' + CALIBRAGEM_CAFE + ' adiada: vitrine vazia (ainda nao carregada).');
      return (_ultimo = { ok: false, adiada: true, motivo: 'vitrine vazia' });
    }

    // 1. Categoria (so cria; nunca mexe numa 'cafe' que ja exista).
    let categoriaCriada = false;
    if (!taxo.categorias[NICHO_CAFE]) {
      deps.salvarCategorias({
        categorias: { ...taxo.categorias, [NICHO_CAFE]: JSON.parse(JSON.stringify(CATEGORIA_CAFE)) },
        versao: (Number(taxo.versao) || 0) + 1,
      });
      categoriaCriada = true;
    }

    // 2. Vitrine.
    const lista = deps.lista || listaCafe();
    const pausa = deps.pausa || (() => new Promise(r => setImmediate(r)));
    let novos = 0, marcados = 0, jaCafe = 0, outroNicho = 0;
    for (let i = 0; i < lista.length; i++) {
      const p = lista[i];
      const ex = deps.itemVitrine(p.asin);
      if (!ex) {
        deps.salvarItemVitrine({
          asin: p.asin, loja: 'Amazon', nome: p.nome || ('Produto ' + p.asin),
          url: 'https://www.amazon.com.br/dp/' + p.asin,
          nicho: NICHO_CAFE, etiqueta: ETIQUETA_CAFE,
        });
        novos++;
      } else {
        const n = String(ex.nicho || '').trim();
        if (!n) { deps.salvarItemVitrine({ asin: p.asin, nicho: NICHO_CAFE }); marcados++; }
        else if (n === NICHO_CAFE) jaCafe++;
        else outroNicho++;
      }
      // Cada gravacao reescreve a vitrine inteira (~2 MB): respiro para o boot
      // nao travar o event loop de uma vez.
      if ((i + 1) % 20 === 0) await pausa();
    }

    // 3. Regras do monitor + marcador (por ultimo: so marca se tudo acima rodou).
    const atual = deps.configMonitorPrecos();
    deps.salvarConfigMonitorPrecos({
      regras: { ...atual.regras, porNicho: { ...(atual.regras?.porNicho || {}), [NICHO_CAFE]: { ...REGRA_CAFE } } },
      publicacao: { ...atual.publicacao, cotaPorNicho: { ...(atual.publicacao?.cotaPorNicho || {}), [NICHO_CAFE]: COTA_CAFE } },
      calibragemCafe: CALIBRAGEM_CAFE,
    });

    log('[CAFE] Calibragem ' + CALIBRAGEM_CAFE + ': categoria criada ' + (categoriaCriada ? 'sim' : 'nao')
      + ', itens novos ' + novos + ', existentes marcados ' + marcados + ', ja com outro nicho ' + outroNicho
      + (jaCafe ? ', ja eram cafe ' + jaCafe : '') + ' (lista ' + lista.length + ').');
    return (_ultimo = { ok: true, aplicada: true, calibragem: CALIBRAGEM_CAFE, em: new Date().toISOString(),
      categoriaCriada, novos, marcados, jaCafe, outroNicho, lista: lista.length });
  } catch (e) {
    log('[CAFE] Calibragem ' + CALIBRAGEM_CAFE + ' falhou: ' + e.message);
    return (_ultimo = { ok: false, erro: e.message });
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// COPIA PARA O NICHO CAFE (18/12/2026, pedido do Davi: "cafe e outras coisas
// do nicho que sairam em outros grupos vao tambem para o grupo de cafe").
//
// O classificador nunca devolve 'cafe' (categoria sem keywords), entao oferta
// de cafe capturada/listada/do monitor sai em Bebidas ou nos gerais e nao
// chegava ao grupo cafe. O gancho fica no despacho de oferta do server.js
// (_despacharOfertaParaDestinos): oferta TSP que ja vai para algum grupo que
// nao e do cafe e que e "do nicho cafe" (abaixo) ganha tambem os destinos da
// trilha de categoria 'cafe'. Nao reavalia nota/filtro/curadoria: a oferta ja
// foi aprovada para os outros grupos. CAFE_COPIA=0 desliga (no server.js).
//
// Matcher pelo titulo: texto normalizado (sem acento, minusculo, so letras e
// numeros separados por espaco) e casado por PALAVRA INTEIRA / sequencia de
// palavras. Ordem: (1) frases de EXCLUSAO sao apagadas do texto ("mesa de
// cafe", "cafe da manha", "cor cafe"...), (2) termo FORTE casa sozinho,
// (3) termo FRACO ('cafe', 'coffee', 'moka', 'chaleira') so casa se o titulo
// nao tiver palavra de BLOQUEIO (roupa, calcado, movel, cosmetico, suplemento,
// livro). Listas abaixo: edite aqui. Ao editar, conferir que os 203 nomes de
// nicho-cafe.json continuam casando (termoCafeDoTitulo) e que roupa/movel/
// suplemento "cor cafe" seguem fora.
// ═══════════════════════════════════════════════════════════════════════════

export const TERMOS_CAFE = {
  // Casam sozinhos (marcas e equipamentos que so existem para cafe).
  fortes: [
    'cafeteira', 'cafeteiras', 'cafeteira italiana', 'moedor de cafe', 'moedores de cafe',
    'capsula de cafe', 'capsulas de cafe', 'nespresso', 'dolce gusto', 'dolcegusto', 'nescafe',
    'tres coracoes', '3 coracoes', 'lor', 'illy', 'orfeu', 'melitta', 'lavazza', 'starbucks', 'delta q',
    'baggio cafe', 'pilao capsula', 'pilao capsulas', 'capsula pilao', 'capsulas pilao',
    'hario', 'v60', 'aeropress', 'prensa francesa', 'french press', 'pour over',
    'porta filtro', 'portafiltro', 'filtro de papel', 'vaporizador de leite', 'espumador de leite',
    'maquina de espresso', 'maquina de expresso', 'maquina espresso', 'maquina expresso',
    'cappuccino', 'capuccino', 'mochaccino', 'drip coffee',
  ],
  // So casam sem palavra de bloqueio no titulo.
  fracos: ['cafe', 'cafes', 'coffee', 'moka', 'chaleira', 'chaleiras'],
  // Apagadas do titulo antes de tudo (nao contam nem como forte nem como fraco).
  excluir: [
    'mesa de cafe', 'mesinha de cafe', 'mesa cafe', 'mesas de cafe', 'coffee table',
    'cafe da manha', 'cafe de manha', 'cor cafe', 'tom cafe', 'marrom cafe', 'cor moka',
    'cafe verde', 'extrato de cafe', 'cafe com deus pai',
  ],
  // Contexto que tira o termo FRACO (cafe como cor, aroma ou tema).
  bloqueiam: [
    // roupa, calcado e acessorio
    'bota', 'botas', 'botina', 'sandalia', 'sandalias', 'sapato', 'sapatos', 'sapatilha', 'tenis',
    'chinelo', 'scarpin', 'mocassim', 'camisa', 'camiseta', 'blusa', 'vestido', 'saia', 'calca',
    'bermuda', 'jaqueta', 'casaco', 'moletom', 'cardigan', 'meia', 'meias', 'cueca', 'calcinha',
    'sutia', 'pijama', 'bolsa', 'mochila', 'carteira', 'cinto', 'oculos',
    // movel e casa
    'mesa', 'mesinha', 'sofa', 'poltrona', 'cadeira', 'puff', 'rack', 'estante', 'tapete',
    'cortina', 'almofada', 'colcha', 'lencol', 'edredom', 'tinta',
    // cosmetico e aroma
    'sabonete', 'esfoliante', 'shampoo', 'condicionador', 'hidratante', 'perfume', 'colonia',
    'esmalte', 'batom', 'vela', 'difusor', 'aromatizador',
    // suplemento e livro
    'suplemento', 'termogenico', 'pre treino', 'cafeina', 'whey', 'livro', 'devocional',
  ],
};

export function normalizarTituloCafe(s) {
  return ' ' + String(s || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
    .replace(/['\u2019`\u00b4]/g, '').replace(/[^a-z0-9]+/g, ' ').trim() + ' ';
}
const _termosNorm = lista => lista.map(t => normalizarTituloCafe(t)).filter(t => t.trim());
let _cacheTermos = null;
function termosNormalizados() {
  if (_cacheTermos && _cacheTermos.fonte === TERMOS_CAFE) return _cacheTermos;
  return (_cacheTermos = { fonte: TERMOS_CAFE,
    fortes: _termosNorm(TERMOS_CAFE.fortes), fracos: _termosNorm(TERMOS_CAFE.fracos),
    // frases mais longas primeiro: "mesinha de cafe" antes de "mesa cafe"
    excluir: _termosNorm(TERMOS_CAFE.excluir).sort((a, b) => b.length - a.length),
    bloqueiam: _termosNorm(TERMOS_CAFE.bloqueiam) });
}

/** Termo de cafe que o titulo casou (ex. 'cafeteira'), ou null. */
export function termoCafeDoTitulo(titulo) {
  let t = normalizarTituloCafe(titulo);
  if (!t.trim()) return null;
  const T = termosNormalizados();
  for (const ex of T.excluir) while (t.includes(ex)) t = t.replace(ex, ' ');
  const forte = T.fortes.find(f => t.includes(f));
  if (forte) return forte.trim();
  const fraco = T.fracos.find(f => t.includes(f));
  if (!fraco) return null;
  if (T.bloqueiam.some(b => t.includes(b))) return null;
  return fraco.trim();
}

function tituloDaOferta(oferta) {
  const de = oferta?.dadosExtraidos || {};
  const t = de.titulo || de.nome || oferta?.titulo || oferta?.nome || '';
  if (String(t).trim()) return String(t);
  const l = String(oferta?.mensagemFormatada || '').split('\n').find(x => x.trim()) || '';
  return l.replace(/[*_~`]/g, '').trim();
}

/**
 * A oferta e do nicho cafe? deps: { itemVitrine } (injetado pelo server.js).
 * Devolve { motivo:'vitrine'|'titulo', termo?, titulo } ou null. Nunca lanca.
 */
export function ehProdutoDoNichoCafe(oferta, deps = {}) {
  try {
    if (!oferta) return null;
    const de = oferta.dadosExtraidos || {};
    const titulo = tituloDaOferta(oferta);
    if (typeof deps.itemVitrine === 'function') {
      const ids = [de.asin, oferta.asin, de.itemId].map(x => String(x || '').trim()).filter(Boolean);
      for (const id of new Set([...ids, ...ids.map(x => x.toUpperCase())])) {
        const it = deps.itemVitrine(id);
        if (it && String(it.nicho || '').trim().toLowerCase() === NICHO_CAFE) return { motivo: 'vitrine', titulo };
      }
    }
    const termo = termoCafeDoTitulo(titulo);
    return termo ? { motivo: 'titulo', termo, titulo } : null;
  } catch (e) { return null; }
}

// Contadores das copias (memoria, desde o boot) para o GET /nicho-cafe.
const _copias = { total: 0, grupos: 0, porMotivo: {}, ultimas: [] };
export function registrarCopiaCafe({ id = null, titulo = '', motivo = '', termo = null, origem = null, grupos = 0, enviados = 0 } = {}) {
  _copias.total++;
  _copias.grupos += Number(enviados) || 0;
  const chave = motivo === 'titulo' && termo ? 'titulo:' + termo : (motivo || '?');
  _copias.porMotivo[chave] = (_copias.porMotivo[chave] || 0) + 1;
  _copias.ultimas.unshift({ em: new Date().toISOString(), id, titulo: String(titulo || '').slice(0, 100),
    motivo: chave, origem: origem || null, grupos, enviados });
  _copias.ultimas.splice(30);
}
export function estadoCopiasCafe() {
  return { desdeBoot: _copias.total, gruposRecebidos: _copias.grupos, porMotivo: { ..._copias.porMotivo },
    ultimas: _copias.ultimas.slice() };
}
