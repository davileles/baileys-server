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
// Com o parametro NOVO, utm_content ja vem com o nome do conjunto pela macro
// da Meta, mas a macro devolve o nome ANTIGO (de antes de o gestor renomear),
// que nao casa com o nome atual. Os ids cj (conjunto) e an (anuncio) que vem
// junto sao confiaveis, entao a traducao por id vale sempre que achar, mesmo
// quando utm_content e um nome (medido em 16/12: 126 cliques com nome antigo
// tinham id que traduz para o nome certo).
// Nome com '[ 18]' (o '+' da URL virou espaco) volta a '[+18]' (consertarMaisDoNome).
// Modulo puro (sem rede nem disco): a leitura do arquivo entra por injecao.
// ═══════════════════════════════════════════════════════════════════════════

const SO_DIGITOS = /^\d+$/;

function _str(v) { return String(v ?? '').trim(); }

// '[ 18]' -> '[+18]': o '+' do nome do conjunto chega como espaco quando a URL
// nao foi codificada. Troca '[' + espaco + digito por '[+' + digito.
// Valor que nao e string volta como veio.
export function consertarMaisDoNome(nome) {
  if (typeof nome !== 'string') return nome;
  return nome.replace(/\[ (?=\d)/g, '[+');
}

// Normaliza o JSON lido do repo para { anuncios, conjuntos } (objetos simples).
export function normalizarMapaIds(json) {
  const obj = (x) => (x && typeof x === 'object' && !Array.isArray(x)) ? x : {};
  const j = obj(json);
  return { anuncios: obj(j.anuncios), conjuntos: obj(j.conjuntos), atualizadoEm: j.atualizadoEm || null };
}

// Texto a usar como "nome do conjunto" do clique. Ordem:
//  1. conjuntos[cj], depois anuncios[an] -- para qualquer clique, mesmo com
//     nome no utm_content (a macro da Meta devolve o nome antigo do conjunto;
//     o id traduz para o nome atual);
//  2. se utm_content for so digitos (ou vazio): anuncios[utm.content],
//     conjuntos[utm.term], conjuntos[utm.content] (parametro antigo);
//  3. sem traducao: utm_content com nome volta com o '+' consertado
//     (consertarMaisDoNome); senao, o utm_content como veio.
// Com mapa nulo ou vazio, o resultado e o de antes (nome consertado ou
// utm_content original).
export function conjuntoDoCliqueMeta(ck, mapa) {
  const utm = (ck && ck.utm) || {};
  const content = _str(utm.content);
  const ehNome = !!content && !SO_DIGITOS.test(content);
  const m = mapa || {};
  const an = m.anuncios || {}, cj = m.conjuntos || {};
  const tentativas = [
    [cj, _str(ck && ck.cj)],
    [an, _str(ck && ck.an)],
  ];
  if (!ehNome) {
    tentativas.push(
      [an, content],
      [cj, _str(utm.term)],
      [cj, content],
    );
  }
  for (const [tab, id] of tentativas) {
    if (!id || !Object.prototype.hasOwnProperty.call(tab, id)) continue;
    const nome = _str(tab[id]);
    if (nome) return nome;
  }
  return ehNome ? consertarMaisDoNome(utm.content) : utm.content;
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
