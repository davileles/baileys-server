// ═══════════════════════════════════════════════════════════════════════════
// trafego-ids.js — traducao de ids da Meta para o nome do conjunto (17/12/2026).
//
// O retrato de trafego por conjunto (/grupos/membros/trafego/conjuntos) agrupa
// os cliques no convite por utm_content = nome do conjunto. Com o parametro
// ANTIGO do gestor, utm_content e so o NUMERO do anuncio (utm_term = id do
// conjunto, utm_campaign = id da campanha), sem cj/an: esses cliques viravam
// linhas soltas "conjunto-sem-gasto" com um numero no nome. Aqui eles sao
// traduzidos pelo mapa dados/anuncios/ids-meta.json (gerado por
// dados/anuncios/ler_meta.py, conta Tica, acumulativo):
//   { atualizadoEm, anuncios: { idAnuncio: nomeConjunto }, conjuntos: { idConjunto: nomeConjunto } }
// Modulo puro (sem rede nem disco): a leitura do arquivo entra por injecao.
// ═══════════════════════════════════════════════════════════════════════════

const SO_DIGITOS = /^\d+$/;

function _str(v) { return String(v ?? '').trim(); }

// Normaliza o JSON lido do repo para { anuncios, conjuntos } (objetos simples).
export function normalizarMapaIds(json) {
  const obj = (x) => (x && typeof x === 'object' && !Array.isArray(x)) ? x : {};
  const j = obj(json);
  return { anuncios: obj(j.anuncios), conjuntos: obj(j.conjuntos), atualizadoEm: j.atualizadoEm || null };
}

// Texto a usar como "nome do conjunto" do clique. Clique que ja traz nome no
// utm_content fica como esta. Se utm_content for so digitos (ou vazio), tenta,
// nesta ordem: conjuntos[cj], anuncios[an], anuncios[utm.content],
// conjuntos[utm.term], conjuntos[utm.content]. Sem traducao, devolve o
// utm_content original (comportamento antigo).
export function conjuntoDoCliqueMeta(ck, mapa) {
  const utm = (ck && ck.utm) || {};
  const content = _str(utm.content);
  if (content && !SO_DIGITOS.test(content)) return utm.content;
  const m = mapa || {};
  const an = m.anuncios || {}, cj = m.conjuntos || {};
  const tentativas = [
    [cj, _str(ck && ck.cj)],
    [an, _str(ck && ck.an)],
    [an, content],
    [cj, _str(utm.term)],
    [cj, content],
  ];
  for (const [tab, id] of tentativas) {
    if (!id || !Object.prototype.hasOwnProperty.call(tab, id)) continue;
    const nome = _str(tab[id]);
    if (nome) return nome;
  }
  return utm.content;
}

// Carregador com cache: `ler()` devolve o JSON (lanca em falha). Nunca lanca:
// devolve { mapa, aviso }. Falha mantem o ultimo mapa bom (se houver) e
// tenta de novo depois de ttlFalhaMs.
export function criarCarregadorIdsMeta(ler, { ttlMs = 30 * 60000, ttlFalhaMs = 5 * 60000, agora = () => Date.now() } = {}) {
  let cache = null;      // { em, ttl, mapa, aviso }
  let ultimoBom = null;
  return async function carregar() {
    if (cache && agora() - cache.em < cache.ttl) return { mapa: cache.mapa, aviso: cache.aviso };
    try {
      const mapa = normalizarMapaIds(await ler());
      ultimoBom = mapa;
      cache = { em: agora(), ttl: ttlMs, mapa, aviso: null };
    } catch (e) {
      const aviso = 'mapa de ids da Meta (anuncios/ids-meta.json) indisponivel: ' + (e && e.message || e)
        + (ultimoBom ? ' (usando o ultimo lido)' : ' (cliques com id numerico sem traducao)');
      cache = { em: agora(), ttl: ttlFalhaMs, mapa: ultimoBom || { anuncios: {}, conjuntos: {}, atualizadoEm: null }, aviso };
    }
    return { mapa: cache.mapa, aviso: cache.aviso };
  };
}
