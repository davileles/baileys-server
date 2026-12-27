// ═══════════════════════════════════════════════════════════════════════════
// radar-ml.js — Mercado Livre.
//
// Diferente da Magalu, aqui existe API OFICIAL de produtos (api.mercadolibre.com),
// entao o preco volta a ser verificado, como na Amazon e na Shopee.
//
// Autenticacao OAuth2 com authorization_code + refresh_token:
//   - o operador autoriza UMA vez em /ml/conectar;
//   - o access_token dura ~6h e e renovado sozinho pelo refresh_token;
//   - os tokens ficam em ./sessao/ml_token.json.
//
// Requisitos no Railway:
//   ML_CLIENT_ID, ML_CLIENT_SECRET   da aplicacao criada no DevCenter
//   ML_TAG                            etiqueta de afiliado (opcional para consulta)
// ═══════════════════════════════════════════════════════════════════════════

import { readFileSync, writeFileSync, existsSync, mkdirSync, renameSync } from 'fs';
import { credencialTsp } from './config-tsp.js';
import { tenantContexto } from './tenants.js';
import {
  resolverPrecoDe, precoDeDoLd, precoDeDoEstado, precoDeDoDom,
  descontoDeclaradoNoHtml, numeroJson,
  FONTE_API, FONTE_LDJSON, FONTE_ESTADO, FONTE_DOM,
} from './preco-de.js';

const SESSAO_DIR = './sessao';
// Token OAuth por OPERADOR (fase 2.3): cada um autoriza a propria conta do
// Mercado Livre. Raiz mantem o caminho historico; demais em tenants/<id>/.
function tenantMl() { return tenantContexto() || 'tsp'; }
function tokenPath() {
  const id = tenantMl();
  if (id === 'tsp') return SESSAO_DIR + '/ml_token.json';
  const dir = SESSAO_DIR + '/tenants/' + id;
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  return dir + '/ml_token.json';
}
const API = 'https://api.mercadolibre.com';
const AUTH = 'https://auth.mercadolivre.com.br';

export const ML_REDIRECT_URI =
  process.env.ML_REDIRECT_URI ||
  'https://baileys-server-production-ebfe.up.railway.app/ml/callback';

const _toks = new Map();   // tenantId -> { access_token, refresh_token, expira_em } | null
function tokAtual()  { return _toks.get(tenantMl()) || null; }
function tokDef(t)   { _toks.set(tenantMl(), t); return t; }

export function credenciaisMlOk() {
  return !!(credencialTsp('ML_CLIENT_ID') && credencialTsp('ML_CLIENT_SECRET'));
}
export function tagMl() { return credencialTsp('ML_TAG') || null; }

// Tag por produto (pool criado a mao no painel do ML). Sem pool devolve null e
// tudo segue com a tag unica da conta.
import { tagMlDoProduto, salvarItemVitrine } from './radar-amazon.js';
// A etiqueta do ML e escolhida pela CATEGORIA do produto, entao a geracao de
// link precisa saber classificar. categorizador.js so depende de fs e do sync,
// entao nao ha ciclo de import aqui.
import { classificarProduto, categoriaConfiavel, palavraDaTrilhaNoTexto } from './categorizador.js';
import { pedirPaginaMl, extensaoPaginasOnline, motivoIndisponivelPaginasMl } from './paginas-ml.js';

function carregarToken() {
  try { if (existsSync(tokenPath())) tokDef(JSON.parse(readFileSync(tokenPath(), 'utf-8'))); }
  catch (e) { tokDef(null); }
  return tokAtual();
}
function salvarToken(t) {
  tokDef(t);
  try { writeFileSync(tokenPath(), JSON.stringify(t, null, 2), 'utf-8'); }
  catch (e) { console.log('[ML] Erro ao salvar token:', e.message); }
}

export function estadoMl() {
  if (!tokAtual()) carregarToken();
  const _tok = tokAtual();   // leitura local do operador do contexto
  return {
    apiOfertasCatalogo: estadoBloqueioItemsMl(),
    credenciais: credenciaisMlOk(),
    tag: tagMl(),
    autorizado: !!_tok?.refresh_token,
    expiraEm: _tok?.expira_em ? new Date(_tok.expira_em).toISOString() : null,
    tokenValido: !!(_tok?.access_token && Date.now() < (_tok.expira_em || 0)),
    redirectUri: ML_REDIRECT_URI,
    diagnostico: {
      ML_CLIENT_ID_presente: !!credencialTsp('ML_CLIENT_ID'),
      ML_CLIENT_SECRET_presente: !!credencialTsp('ML_CLIENT_SECRET'),
      ML_TAG_presente: !!credencialTsp('ML_TAG'),
      variaveis_ml_vistas: Object.keys(process.env).filter(k => /^ML_/.test(k)).sort(),
    },
  };
}

/** URL para o operador autorizar a aplicacao. Uma vez so. */
export function urlAutorizacao(estado = 'cdv') {
  const p = new URLSearchParams({
    response_type: 'code',
    client_id: credencialTsp('ML_CLIENT_ID'),
    redirect_uri: ML_REDIRECT_URI,
    state: estado,
  });
  return AUTH + '/authorization?' + p.toString();
}

async function pedirToken(corpo) {
  const res = await fetch(API + '/oauth/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Accept': 'application/json' },
    body: new URLSearchParams(corpo).toString(),
    signal: AbortSignal.timeout(20000),
  });
  const d = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error('HTTP ' + res.status + ' — ' + (d.message || d.error || 'falha ao obter token'));
  // Renova 5 min antes do vencimento real, para nao correr o risco de usar um
  // token que expira no meio da chamada.
  salvarToken({
    access_token: d.access_token,
    refresh_token: d.refresh_token || tokAtual()?.refresh_token || null,
    expira_em: Date.now() + ((d.expires_in || 21600) - 300) * 1000,
    user_id: d.user_id ?? tokAtual()?.user_id ?? null,
  });
  return tokAtual();
}

/** Troca o 'code' do callback pelo par de tokens. */
export async function trocarCodePorToken(code) {
  return pedirToken({
    grant_type: 'authorization_code',
    client_id: credencialTsp('ML_CLIENT_ID'),
    client_secret: credencialTsp('ML_CLIENT_SECRET'),
    code,
    redirect_uri: ML_REDIRECT_URI,
  });
}

async function renovar() {
  if (!tokAtual()?.refresh_token) throw new Error('sem refresh_token — autorize em /ml/conectar');
  console.log('[ML] Renovando access_token…');
  return pedirToken({
    grant_type: 'refresh_token',
    client_id: credencialTsp('ML_CLIENT_ID'),
    client_secret: credencialTsp('ML_CLIENT_SECRET'),
    refresh_token: tokAtual().refresh_token,
  });
}

async function tokenValido() {
  if (!tokAtual()) carregarToken();
  if (!tokAtual()) throw new Error('não autorizado — acesse /ml/conectar');
  if (Date.now() >= (tokAtual().expira_em || 0)) await renovar();
  return tokAtual().access_token;
}

// ── DISJUNTOR DA API DE OFERTAS DO CATALOGO (25/11/2026) ─────────────────
// Desde 23/11/2026 o ML responde 403 PolicyAgent (PA_UNAUTHORIZED_RESULT_FROM_
// POLICIES) a /products/{id}/items para o nosso app — token valido, reconectar
// em /ml/conectar nao resolve; /products/{id}, categorias e highlights seguem
// 200. Cada chamada bloqueada so gastava tempo (a varredura do monitor levava
// 47 min) e enchia o log. Com o 403 da politica, a rota fica fechada por
// ML_ITEMS_BLOQUEIO_H (6) horas: quem chama recebe erro com bloqueioItems e
// segue direto para a pagina pela extensao. Passado o prazo, a 1a chamada real
// testa de novo. ML_ITEMS_BLOQUEIO_H=0 desliga.
const ITEMS_BLOQUEIO_MS = Number(process.env.ML_ITEMS_BLOQUEIO_H ?? 6) * 3600000;
const RE_CAMINHO_ITEMS = /^\/products\/[^/?]+\/items(\?|$)/i;
let _bloqueioItems = { ate: 0, desde: null, ultimoEm: null, vezes: 0, pulados: 0 };
function erroBloqueioItems() {
  const e = new Error('ML 403: API de ofertas do catalogo bloqueada pelo ML (PolicyAgent) — leitura pela pagina');
  e.bloqueioItems = true;
  return e;
}
export function apiItemsMlBloqueada() { return ITEMS_BLOQUEIO_MS > 0 && Date.now() < _bloqueioItems.ate; }
export function estadoBloqueioItemsMl() {
  return { ativo: apiItemsMlBloqueada(), ate: _bloqueioItems.ate ? new Date(_bloqueioItems.ate).toISOString() : null,
           desde: _bloqueioItems.desde, ultimoEm: _bloqueioItems.ultimoEm, vezes: _bloqueioItems.vezes,
           puladosDesdeBoot: _bloqueioItems.pulados };
}

async function apiMl(caminho) {
  const ehItems = RE_CAMINHO_ITEMS.test(caminho);
  if (ehItems && apiItemsMlBloqueada()) { _bloqueioItems.pulados++; throw erroBloqueioItems(); }
  let token = await tokenValido();
  let res = await fetch(API + caminho, {
    headers: { 'Authorization': 'Bearer ' + token, 'Accept': 'application/json' },
    signal: AbortSignal.timeout(20000),
  });
  // 401 fora da janela prevista: renova e tenta uma vez.
  if (res.status === 401) {
    await renovar();
    token = tokAtual().access_token;
    res = await fetch(API + caminho, {
      headers: { 'Authorization': 'Bearer ' + token, 'Accept': 'application/json' },
      signal: AbortSignal.timeout(20000),
    });
  }
  const d = await res.json().catch(() => null);
  if (ehItems && res.status === 403 && ITEMS_BLOQUEIO_MS > 0
      && (d?.code === 'PA_UNAUTHORIZED_RESULT_FROM_POLICIES' || d?.blocked_by === 'PolicyAgent')) {
    const agora = Date.now();
    if (!_bloqueioItems.desde || agora - Date.parse(_bloqueioItems.ultimoEm || 0) > ITEMS_BLOQUEIO_MS * 2) _bloqueioItems.desde = new Date(agora).toISOString();
    _bloqueioItems.ate = agora + ITEMS_BLOQUEIO_MS;
    _bloqueioItems.ultimoEm = new Date(agora).toISOString();
    _bloqueioItems.vezes++;
    console.warn('[ML] /products/{id}/items bloqueada pelo ML (403 PolicyAgent) — preco do ML so pela pagina ate '
      + new Date(_bloqueioItems.ate).toLocaleTimeString('pt-BR', { timeZone: 'America/Sao_Paulo', hour: '2-digit', minute: '2-digit' }));
    throw erroBloqueioItems();
  }
  if (!res.ok) throw new Error('ML ' + res.status + ': ' + (d?.message || d?.error || 'erro'));
  return d;
}

// ── LINKS ─────────────────────────────────────────────────────────────────

const REGEX_URL_ML = /https?:\/\/(?:[\w-]+\.)*(?:mercadolivre\.com\.br|mercadolibre\.com|meli\.la|mercadolivre\.com)\/\S+/gi;

export function ehLinkMl(texto) {
  return new RegExp(REGEX_URL_ML.source, 'i').test(String(texto || ''));
}

/** Acha o MLB… em qualquer formato de URL do ML. */
export function idDeUrl(url) {
  const s = String(url || '');
  const m = s.match(/\bMLB-?(\d{6,})/i);
  return m ? 'MLB' + m[1] : null;
}

// ── RESOLUCAO DE LINK ─────────────────────────────────────────────────────
// Tres formatos chegam pelos grupos e pelo painel:
//   1. pagina de produto — /p/MLB123 ou /up/MLBU123 (catalogo unificado)
//   2. encurtador        — meli.la/xxxx e /sec/xxxx
//   3. perfil de afiliado — /social/<usuario>?ref=<token>
// O (3) e o formato que os SEUS links de afiliado assumem: meli.la redireciona
// para ele, e a pagina embute o produto destacado num bloco 'show_product'.

const RE_ENCURTADOR_ML = /^https?:\/\/(www\.)?meli\.la\/|\/sec\//i;
const RE_SOCIAL_ML = /mercadolivre\.com(\.br)?\/social\//i;

/** Qualquer id de produto do ML, incluindo o do catalogo unificado (MLBU). */
export function idProdutoMl(url) {
  const s = String(url || '');
  const m = s.match(/\/(?:p|up)\/(MLBU?\d{6,})/i) || s.match(/(?:^|[^A-Za-z0-9])(MLBU\d{6,})/i);
  return m ? m[1].toUpperCase() : idDeUrl(s);
}

/**
 * Converte qualquer um dos tres formatos na URL da pagina do produto.
 *
 * Importante: URL que ja e do dominio principal NAO passa pelo resolvedor de
 * encurtador. Ele faz ate 6 requisicoes ANONIMAS (sem o cookie de sessao), e
 * era isso que derrubava /up/MLBU na tela antibot — o id nao era reconhecido,
 * o codigo achava que era link curto e disparava a cascata.
 */
export async function resolverLinkMl(url) {
  return (await resolverLinkMlComCard(url)).url;
}

/**
 * Mesma resolucao, mas devolvendo TAMBEM o card do perfil social.
 *
 * Existe porque o card morria aqui dentro: quem chamava resolverLinkMl recebia
 * so a URL, e o preco lido do perfil — unica fonte para anuncio classico — era
 * jogado fora junto com o resto do retorno. Quem precisa do preco chama esta;
 * quem so quer a URL continua chamando a de cima.
 *
 * @returns {{url:string, card:object|null, titulo:string|null}}
 */
export async function resolverLinkMlComCard(url) {
  let alvo = String(url || '').trim();
  if (!alvo) return { url: alvo, card: null, titulo: null, origemProduto: null };

  if (RE_ENCURTADOR_ML.test(alvo)) alvo = await resolverEncurtadorMl(alvo);

  if (RE_SOCIAL_ML.test(alvo)) {
    const prod = await produtoDePerfilSocial(alvo);
    if (!prod?.url) throw new Error('link de perfil de afiliado sem produto identificavel');
    return {
      url: prod.url,
      titulo: prod.titulo || null,
      origemProduto: prod.origemProduto || null,
      card: prod.preco
        ? { preco: prod.preco, precoDe: prod.precoDe || null, titulo: prod.titulo || null,
            imagem: prod.imagem || null, freteGratis: !!prod.freteGratis,
            catalogoId: prod.catalogoId || null }
        : null,
    };
  }
  return { url: alvo, card: null, titulo: null, origemProduto: null };
}

/**
 * Foto pelo NOSSO link de afiliado. Rede de seguranca para quando a leitura
 * de dados volta sem imagem: catalogo unificado (/products/{MLBU} e 403) e
 * anuncio classico lido pela API sem /products/{MLB}. O meli.la resolve no
 * nosso perfil social, cujo og:image e a foto do item em destaque — o mesmo
 * que o link abre. Nunca lanca: sem foto, a oferta sai como antes.
 */
async function imagemPeloNossoLinkMl(link) {
  try {
    if (!link) return null;
    let alvo = String(link).trim();
    if (RE_ENCURTADOR_ML.test(alvo)) alvo = await resolverEncurtadorMl(alvo);
    if (!RE_SOCIAL_ML.test(alvo)) return null;
    const prod = await produtoDePerfilSocial(alvo);
    return prod?.imagem || null;
  } catch (e) {
    console.warn('[ML] foto pelo nosso link (' + link + '):', e.message);
    return null;
  }
}

async function resolverEncurtadorMl(url, tentativas = 6) {
  let atual = url;
  for (let i = 0; i < tentativas; i++) {
    // idProdutoMl, nao idDeUrl: idDeUrl ignora o catalogo unificado (MLBU),
    // entao o laco dava mais um hop e batia na propria pagina do produto —
    // requisicao inutil e, com o antibot ligado, tocando o endereco bloqueado.
    if (idProdutoMl(atual)) return atual;
    // Caiu no perfil de afiliado. Com o leitor social de pe, quem resolve dali
    // em diante e produtoDePerfilSocial (uma leitura, com cookie) — seguir
    // redirect aqui so gastaria requisicao anonima. Com o leitor desligado ou
    // pausado, devolve como esta e deixa resolverLinkMl reportar o descarte.
    if (RE_SOCIAL_ML.test(atual)) return atual;
    const res = await fetch(atual, {
      method: 'GET', redirect: 'manual',
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36',
        'Accept-Language': 'pt-BR,pt;q=0.9', 'Range': 'bytes=0-0',
      },
      signal: AbortSignal.timeout(12000),
    });
    const loc = res.headers.get('location');
    if (!loc) return res.url || atual;
    atual = new URL(loc, atual).href;
  }
  return atual;
}

export async function extrairIdsMl(texto) {
  const urls = [...new Set(String(texto || '').match(REGEX_URL_ML) || [])]
    .map(u => u.replace(/[)\]}.,;!]+$/, ''));
  const ids = new Set();
  for (const url of urls) {
    // idProdutoMl reconhece tambem o catalogo unificado (/up/MLBU), que o
    // idDeUrl ignora — sem isso o link era descartado antes de virar oferta.
    let id = idProdutoMl(url);
    if (!id) {
      try { id = idProdutoMl(await resolverLinkMl(url)); }
      catch (e) { console.warn('[ML] Falha ao resolver', url, '-', e.message); }
    }
    if (id) ids.add(id); else console.warn('[ML] Sem id de produto para', url);
  }
  return [...ids];
}

/** Acrescenta a etiqueta de afiliado ao permalink do produto. */
export function comTagAfiliado(url) {
  const tag = tagMl();
  if (!url || !tag) return url;
  try {
    const u = new URL(url);
    u.searchParams.set('matt_word', tag);
    u.searchParams.set('matt_tool', tag);
    return u.href;
  } catch (e) { return url; }
}

// ── PRODUTOS VIA PAINEL DE AFILIADOS ──────────────────────────────────────
// A API publica (api.mercadolibre.com/items) devolve 403 para itens de
// terceiros. Com o cookie de sessao, porem, a pagina do produto abre normal —
// e o ML publica os dados em JSON-LD, que e um contrato estavel o suficiente.

const REGEX_LD_JSON = /<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;

function extrairLdProduto(html) {
  for (const m of html.matchAll(REGEX_LD_JSON)) {
    try {
      const dado = JSON.parse(m[1].trim());
      const lista = Array.isArray(dado) ? dado : [dado];
      for (const d of lista) {
        if (d && (d['@type'] === 'Product' || d['@type'] === 'ProductGroup')) return d;
      }
    } catch (e) { /* bloco malformado: segue para o proximo */ }
  }
  return null;
}

// ── TRILHA DE CATEGORIA (breadcrumb) ──────────────────────────────────────
// O classificador ja usa breadcrumb da Amazon como fonte de maior confianca;
// sem isto, tudo que vem do ML e decidido so por palavra no titulo — que e
// exatamente onde o classificador erra. A pagina ja esta em maos aqui, entao
// ler a trilha nao custa nem uma requisicao a mais.
const LIXO_TRILHA_ML = /^(voltar|inicio|in\u00edcio|home|mercado livre|todas as categorias|categorias)$/i;

// Passada unica (07/12/2026): "&amp;quot;" vira "&quot;", nunca '"'. Tambem
// trata &apos;, &#x27; e numericas genericas (&#NNN;, &#xHH;); entidade
// desconhecida ou code point invalido fica como esta. Titulo do card do
// perfil social chegava com "50&quot;" e saia assim nos grupos.
const ENTIDADES_NOMEADAS_ML = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
function decodificarEntidades(s) {
  return String(s).replace(/&(?:#[xX]([0-9a-fA-F]{1,6})|#([0-9]{1,7})|([a-zA-Z]+));/g, (m, hex, dec, nome) => {
    if (nome) {
      return Object.prototype.hasOwnProperty.call(ENTIDADES_NOMEADAS_ML, nome) ? ENTIDADES_NOMEADAS_ML[nome] : m;
    }
    const cp = hex ? parseInt(hex, 16) : parseInt(dec, 10);
    if (!Number.isFinite(cp) || cp <= 0 || cp > 0x10FFFF || (cp >= 0xD800 && cp <= 0xDFFF)) return m;
    try { return String.fromCodePoint(cp); } catch (e) { return m; }
  });
}

function limparTrilhaMl(nomes) {
  const limpos = [...new Set((nomes || [])
    .map(n => decodificarEntidades(n).replace(/\s+/g, ' ').trim())
    .filter(n => n && n.length > 1 && !LIXO_TRILHA_ML.test(n)))];
  if (!limpos.length) return null;
  return { categoria: limpos[0], caminho: limpos.slice(0, 5).join(' > ') };
}

/** Trilha de categoria do anuncio. JSON-LD primeiro; nav.andes-breadcrumb depois. */
export function extrairTrilhaMl(html) {
  for (const m of String(html || '').matchAll(REGEX_LD_JSON)) {
    try {
      const dado = JSON.parse(m[1].trim());
      for (const d of (Array.isArray(dado) ? dado : [dado])) {
        if (d?.['@type'] !== 'BreadcrumbList') continue;
        const t = limparTrilhaMl((d.itemListElement || [])
          .map(e => e?.name || e?.item?.name || ''));
        if (t) return t;
      }
    } catch (e) { /* bloco malformado: segue */ }
  }
  // O ultimo item do breadcrumb do ML costuma ser o proprio anuncio, sem <a>:
  // ler so os links ja descarta esse ruido de graca.
  const bloco = String(html || '').match(/andes-breadcrumb[\s\S]{0,4000}?<\/(?:nav|ol|ul)>/);
  if (bloco) {
    const nomes = [...bloco[0].matchAll(/<a[^>]*>\s*([^<>]{2,60}?)\s*<\/a>/g)].map(x => x[1]);
    const t = limparTrilhaMl(nomes);
    if (t) return t;
  }
  return null;
}

function metaConteudo(html, prop) {
  const m = html.match(new RegExp('<meta[^>]+(?:property|name)=["\']' + prop + '["\'][^>]*content=["\']([^"\']+)', 'i'));
  return m ? m[1] : null;
}

// ── PRECO CHEIO PELA API OFICIAL ──────────────────────────────────────────
// /items/{id}/prices e a fonte mais confiavel do valor riscado, mas responde
// 403 para itens de terceiros dependendo do escopo autorizado do app. Em vez
// de nunca tentar (era o caso ate aqui: o pipeline so raspava HTML) ou de
// insistir a cada produto, tenta e se desliga sozinha depois de tres recusas
// seguidas. Uma resposta boa religa o contador; o proximo boot zera tudo.
let _apiPrecosFalhas = 0;
const API_PRECOS_MAX_FALHAS = 3;

export function estadoApiPrecosMl() {
  return { ativa: _apiPrecosFalhas < API_PRECOS_MAX_FALHAS, falhasSeguidas: _apiPrecosFalhas };
}

async function precoDeApiMl(id) {
  if (!id || !credenciaisMlOk()) return null;
  if (_apiPrecosFalhas >= API_PRECOS_MAX_FALHAS) return null;
  try {
    const d = await apiMl('/items/' + encodeURIComponent(id) + '/prices');
    _apiPrecosFalhas = 0;
    const refs = [...(d?.reference_prices || []), ...(d?.prices || [])];
    for (const r of refs) {
      const tipo = String(r?.type || '').toLowerCase();
      if (!/was_price|list_price|reference|original/.test(tipo)) continue;
      const v = numeroJson(r?.amount ?? r?.regular_amount);
      if (v) return v;
    }
    return null;
  } catch (e) {
    _apiPrecosFalhas++;
    console.warn('[ML] Preco pela API indisponivel para ' + id + ' (' + e.message +
                 ') — falha ' + _apiPrecosFalhas + '/' + API_PRECOS_MAX_FALHAS);
    return null;
  }
}

// ── ANTIBOT DA PAGINA DE PRODUTO ─────────────────────────────────────────
// O ML nao responde 403 quando desconfia do trafego: devolve HTTP 200 com a
// tela /gz/account-verification ("suspicious-traffic") no lugar da pagina, sem
// JSON-LD nenhum. Ate 25/08 isso passava despercebido — o preco saia null, o
// produto era descartado como "sem preco na pagina", o radar ML ficou o dia
// inteiro mudo, listas de envio foram consumidas item a item e o teste do
// token (linkbuilder) seguia dizendo que estava tudo bem. Aqui o bloqueio e
// nomeado, contado, e a API oficial (quando autorizada) assume a leitura.
const ERRO_ANTIBOT_ML = 'pagina bloqueada pelo antibot do ML';
// Duas variantes ja vistas: /gz/account-verification ("suspicious-traffic",
// pede confirmacao da conta) e /captcha/wall ("Seguridad — Mercado Libre",
// assets abuse-captcha) — esta ultima e a que o IP do Railway recebe.
const RE_ANTIBOT_URL_ML = /\/captcha\/wall|\/gz\/account-verification/i;
const RE_ANTIBOT_ML = /abuse-captcha|suspicious-traffic|\/gz\/account-verification|\/captcha\/wall|Para continuar, confirme que/i;

let _antibot = { desde: null, ultimoEm: null, ultimaUrl: null, bloqueios: 0 };

// Validade do diagnostico. Se a sonda parar (crash, tarefa nao agendada, URL de
// teste sumida), o estado congela em "bloqueado" e o desvio da pagina viraria
// permanente — o sistema deixaria de ler a pagina para sempre por causa de uma
// flag presa. Passado esse prazo sem confirmacao, o bloqueio e tratado como
// desconhecido e a proxima leitura testa a pagina.
// Precisa ser MAIOR que o intervalo da sonda com folga: se a flag vence antes
// da proxima passada, cada produto capturado na janela volta a bater na pagina
// bloqueada — o oposto do que o desvio existe para evitar. Por isso quem define
// o intervalo da sonda (server.js) tambem ajusta esta validade, via
// definirValidadeAntibotMs; o default cobre o intervalo padrao de 24 h.
let _validadeAntibotMs = 30 * 60 * 60 * 1000;

/**
 * Ajusta a validade do diagnostico de antibot. Chamado por quem agenda a sonda,
 * para que os dois numeros nao possam divergir num deploy futuro.
 * @param {number} ms  janela em milissegundos; valores nao positivos sao ignorados
 */
export function definirValidadeAntibotMs(ms) {
  const n = Number(ms);
  if (Number.isFinite(n) && n > 0) _validadeAntibotMs = n;
  return _validadeAntibotMs;
}

// ── SO API OFICIAL ────────────────────────────────────────────────────────
// Politica da operacao: nao tocar em pagina PUBLICA e ANONIMA do ML. Cada
// leitura de PDP alimenta o proprio antibot — e um bloqueio custa o dia inteiro
// de ML, como em 25/08 e 27/08. A API oficial nao tem antibot, nao precisa de
// cookie e nao gasta reputacao de IP.
// (O perfil de afiliado saiu deste corte em 28/08: ele e leitura logada e tem
// politica propria, logo abaixo em ML_SOCIAL.)
//
// O que fica de fora desta regra, de proposito: as paginas LOGADAS (linkbuilder
// e /cupons). Elas vao com cookie de sessao, respondem por um antibot proprio
// (estadoAntibotLogadoMl, hoje limpo) e sao o unico caminho para gerar link de
// afiliado — sem elas nao ha monetizacao. Se um dia for preciso cortar tambem,
// e ML_SO_API=2.
const ML_SO_API = String(process.env.ML_SO_API ?? '1') !== '0';
export function modoSoApiMl() { return ML_SO_API; }
const ERRO_SO_API = 'leitura de pagina do ML desativada (ML_SO_API)';

// ── PERFIL DE AFILIADO (/social/) ─────────────────────────────────────────
// O perfil social entrou no corte do ML_SO_API junto com o PDP anonimo, e isso
// zerou o ML: 28/08 o radar capturou 119 links de grupo-fonte e TODOS eram
// meli.la -> /social/<afiliado>?ref=..., o formato que os grupos usam hoje. Sem
// abrir o perfil nao ha id de produto — o link morre antes de virar oferta, e
// nenhuma API resolve isso (/sites/MLB/search responde 403 para este app).
//
// So que o perfil e lido COM cookie de sessao, igual a /cupons e ao linkbuilder:
// pertence ao balde das paginas LOGADAS, que o proprio ML_SO_API deixa de fora
// de proposito. Medido em producao: o antibot do PDP anonimo estava bloqueado
// desde 27/08 enquanto as paginas logadas seguiam abrindo (0 bloqueios).
//
// Volta, entao, com tres freios que o desenho antigo nao tinha:
//   1. espacamento minimo entre leituras (nao ha rajada);
//   2. contador de bloqueios consecutivos -> pausa automatica;
//   3. leitura boa zera tudo, entao a pausa se desfaz sozinha.
// ML_SOCIAL=0 desliga de novo sem redeploy.
const ML_SOCIAL = String(process.env.ML_SOCIAL ?? '1') !== '0';

// Uma leitura por produto capturado; o radar nao dispara em rajada, mas dois
// grupos-fonte publicando junto chegam quase colados. 4s ja descola.
const ML_SOCIAL_ESPACO_MS = Number(process.env.ML_SOCIAL_ESPACO_MS || 4000);
// Bloqueios seguidos ate desistir, e por quanto tempo. 3 e o suficiente para
// separar soluco (1 tela antibot isolada) de bloqueio real.
const ML_SOCIAL_BLOQUEIOS_PAUSA = 3;
const ML_SOCIAL_PAUSA_MS = Number(process.env.ML_SOCIAL_PAUSA_MIN || 30) * 60000;

let _social = { seguidos: 0, pausadoAte: 0, ultimaEm: 0, lidos: 0, bloqueados: 0 };

// ── PROCEDENCIA DO PRODUTO NO PERFIL SOCIAL (medicao, fase 1) ─────────────
// Link de LISTA de cupons e link de PRODUTO chegam no MESMO formato
// (/social/<tag>?ref=...): a URL nao distingue os dois. O que distingue e o
// bloco CTA "show_product", que so existe quando o ref aponta para um item
// unico. Sem ele a pagina e uma vitrine, e o fallback por og:title casa com o
// PRIMEIRO card da grade — foi assim que uma lista de cupons virou oferta de
// Smart TV com cupom de moda em 30/08.
//
// Nesta fase nada e descartado: so marcamos de onde o produto veio e contamos.
// O numero em /ml/status diz quanto do radar ML depende hoje do fallback; com
// ele na mao se decide se o gate pode ser ligado sem derrubar volume.
let _origemSocial = { destaque: 0, vitrine: 0, ultimaVitrineEm: null, ultimaVitrineUrl: null };

function registrarOrigemSocial(origem, url) {
  if (origem === 'vitrine') {
    _origemSocial.vitrine++;
    _origemSocial.ultimaVitrineEm = new Date().toISOString();
    _origemSocial.ultimaVitrineUrl = String(url || '').slice(0, 160);
  } else _origemSocial.destaque++;
}

/** Contadores de procedencia do produto lido em perfil social. */
export function estadoOrigemSocialMl() {
  const t = _origemSocial.destaque + _origemSocial.vitrine;
  return { ..._origemSocial, total: t,
           pctVitrine: t ? Math.round(1000 * _origemSocial.vitrine / t) / 10 : 0 };
}

/** Estado do leitor de perfil social, para /ml/status e diagnostico. */
export function estadoSocialMl() {
  return {
    ativo: ML_SOCIAL,
    pausado: Date.now() < _social.pausadoAte,
    pausadoAte: _social.pausadoAte ? new Date(_social.pausadoAte).toISOString() : null,
    bloqueiosSeguidos: _social.seguidos,
    lidos: _social.lidos, bloqueados: _social.bloqueados,
    espacoMs: ML_SOCIAL_ESPACO_MS,
    origemProduto: estadoOrigemSocialMl(),
  };
}

/** Pode abrir perfil social agora? */
function socialLiberado() {
  return ML_SOCIAL && Date.now() >= _social.pausadoAte;
}

/** Espera o espacamento minimo desde a ultima leitura de perfil. */
async function espacarSocial() {
  const falta = _social.ultimaEm + ML_SOCIAL_ESPACO_MS - Date.now();
  if (falta > 0) await new Promise(r => setTimeout(r, falta));
  _social.ultimaEm = Date.now();
}

/** Tela antibot no perfil: conta, e ao terceiro seguido pausa o leitor. */
function registrarSocialBloqueado(url) {
  _social.bloqueados++;
  _social.seguidos++;
  registrarAntibotLogadoMl(url);
  if (_social.seguidos >= ML_SOCIAL_BLOQUEIOS_PAUSA && Date.now() >= _social.pausadoAte) {
    _social.pausadoAte = Date.now() + ML_SOCIAL_PAUSA_MS;
    console.warn('[ML] Perfil social: ' + _social.seguidos + ' bloqueios seguidos — leitor pausado por '
      + Math.round(ML_SOCIAL_PAUSA_MS / 60000) + ' min (ate '
      + new Date(_social.pausadoAte).toISOString() + ').');
  }
}

/** Leitura boa: zera o contador e levanta a pausa, sem ninguem reativar nada. */
function registrarSocialOk() {
  _social.lidos++;
  _social.seguidos = 0;
  _social.pausadoAte = 0;
}

export function estadoAntibotMl() {
  const fresco = !!_antibot.ultimoEm && (Date.now() - Date.parse(_antibot.ultimoEm) < _validadeAntibotMs);
  return { ..._antibot, ativo: !!_antibot.desde, confirmadoAgora: !!_antibot.desde && fresco };
}
function registrarAntibotMl(url) {
  _antibot.bloqueios++;
  _antibot.ultimoEm = new Date().toISOString();
  _antibot.ultimaUrl = url;
  if (!_antibot.desde) {
    _antibot.desde = _antibot.ultimoEm;
    console.warn('[ML] Antibot: pagina de produto bloqueada (' + url + ')');
  }
}
function registrarPaginaMlOk() {
  if (_antibot.desde) console.log('[ML] Antibot: pagina de produto voltou a abrir.');
  _antibot.desde = null;
}

// ── ANTIBOT DAS PAGINAS LOGADAS ──────────────────────────────────────────
// Estado separado do bloco acima, e de proposito. Em 27/08 o antibot barrava
// toda pagina publica de produto enquanto /cupons e /afiliados/linkbuilder —
// que vao com o cookie de sessao — seguiam abrindo normalmente: sessao logada
// tem reputacao propria. Tratar os dois como um bloqueio so fazia o sync de
// cupom ser espacado por um bloqueio que nao o atingia, envelhecendo a base de
// graca. Aqui cada superficie responde pelo que de fato mede.
let _antibotLogado = { desde: null, ultimoEm: null, ultimaUrl: null, bloqueios: 0 };

// O sync de cupons roda de hora em hora; 150 min cobrem uma passada perdida sem
// deixar a flag presa se a rotina morrer.
const VALIDADE_LOGADA_MS = 150 * 60 * 1000;

export function estadoAntibotLogadoMl() {
  const fresco = !!_antibotLogado.ultimoEm
    && (Date.now() - Date.parse(_antibotLogado.ultimoEm) < VALIDADE_LOGADA_MS);
  return { ..._antibotLogado, ativo: !!_antibotLogado.desde,
           confirmadoAgora: !!_antibotLogado.desde && fresco };
}

/** Marca que uma pagina logada caiu na tela antibot. */
export function registrarAntibotLogadoMl(url) {
  _antibotLogado.bloqueios++;
  _antibotLogado.ultimoEm = new Date().toISOString();
  _antibotLogado.ultimaUrl = url;
  if (!_antibotLogado.desde) {
    _antibotLogado.desde = _antibotLogado.ultimoEm;
    console.warn('[ML] Antibot: pagina LOGADA bloqueada (' + url + ')');
  }
}

/** Marca leitura logada bem-sucedida — encerra o bloqueio se havia um. */
export function registrarLogadaOkMl() {
  if (_antibotLogado.desde) console.log('[ML] Antibot: paginas logadas voltaram a abrir.');
  _antibotLogado.desde = null;
  _antibotLogado.ultimoEm = new Date().toISOString();
}

/** Tela antibot em pagina logada: nao ha JSON-LD para servir de contraprova. */
export function htmlLogadoBloqueado(html) {
  return RE_ANTIBOT_ML.test(html || '');
}

/** Pagina do ML ou URL final que caiu na tela antibot. Pagina real tem JSON-LD. */
function paginaMlBloqueada(res, html, ld) {
  return RE_ANTIBOT_URL_ML.test(res?.url || '') || (!ld && RE_ANTIBOT_ML.test(html || ''));
}
/** Mesma regra, para HTML que chegou pela extensao (server.js, /ml/pagina/resultado). */
export function paginaMlBloqueadaHtml(urlFinal, html) {
  // Página de busca (lista.mercadolivre) com resultados não é tela de verificação,
  // mesmo que o HTML cite /captcha/wall (vem no referer quando o operador acabou
  // de resolver uma) — só a URL final conta (07/11/2026).
  if (ehPaginaBuscaMl(urlFinal) && RE_CARD_BUSCA_ML.test(html || '')) return RE_ANTIBOT_URL_ML.test(urlFinal || '');
  return paginaMlBloqueada({ url: urlFinal }, html, extrairLdProduto(html || ''));
}

// ── BUSCA DO ML PELA EXTENSAO (07/11/2026) ──────────────────────────────────
// A API do ML não busca por termo; a página de busca abre no Chrome do
// operador (mesma fila da leitura de páginas, motivo 'busca', atrás das páginas
// de produto). Usado pelos avisos de preço para achar o mesmo produto no ML.
// Formato lido em 07/11/2026: <li class="ui-search-layout__item"> com
// poly-card; título em <a class="poly-component__title" href>; preço em
// .poly-price__current (aria-label "188 reais com 91 centavos"); "De" em
// andes-money-amount--previous ("Antes: …"); patrocinado = link click1 /
// is_advertising=true (repete os orgânicos e esconde o produto na query).
const RE_CARD_BUSCA_ML = /class="ui-search-layout__item|class="[^"]*\bpoly-card\b/;
function ehPaginaBuscaMl(u) { return /^https?:\/\/lista\.mercadolivre\.com\.br\//i.test(String(u || '')); }

export function urlBuscaMl(termo) {
  const slug = String(termo || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 120);
  return slug ? 'https://lista.mercadolivre.com.br/' + slug : null;
}

// "188 reais com 91 centavos" / "Antes: 1.299 reais" → número.
function precoDoAriaMl(s) {
  const m = String(s || '').replace(/^Antes:\s*/i, '').match(/([\d.]+)\s*reais?(?:\s*com\s*(\d{1,2})\s*centavos?)?/i);
  if (!m) return null;
  const v = Number(m[1].replace(/\./g, '')) + (m[2] ? Number(m[2]) / 100 : 0);
  return v > 0 ? Math.round(v * 100) / 100 : null;
}

export function interpretarBuscaMl(html, { max = 12 } = {}) {
  const partes = String(html || '').split(/<li class="ui-search-layout__item/).slice(1);
  const out = [], vistos = new Set();
  for (const bruto of partes) {
    const card = bruto.split(/<\/li>/)[0];
    const tag = card.match(/<a\s[^>]*class="poly-component__title"[^>]*>([\s\S]*?)<\/a>/);
    if (!tag) continue;
    const href = decodificarEntidades((tag[0].match(/href="([^"]+)"/) || [])[1] || '');
    if (!href || /click1\.mercadolivre|is_advertising=true/i.test(href)) continue;
    const url = urlCanonicaMl(href);
    const id = idProdutoMl(url);
    if (!id || vistos.has(id)) continue;
    const titulo = decodificarEntidades(tag[1].replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim();
    const atual = card.match(/poly-price__current[\s\S]*?aria-label="([^"]+)"/);
    const preco = precoDoAriaMl(atual?.[1]);
    if (!titulo || !preco) continue;
    const de = card.match(/andes-money-amount--previous[^>]*aria-label="([^"]+)"/);
    const img = card.match(/<img\s[^>]*class="poly-component__picture"[^>]*\ssrc="([^"]+)"/) || card.match(/<img\s[^>]*\ssrc="(https:\/\/http2\.mlstatic\.com[^"]+)"/);
    const pix = /poly-price__discount-complement[\s\S]{0,200}?no Pix/i.test(card);
    vistos.add(id);
    out.push({ id, url, titulo, preco, precoDe: precoDoAriaMl(de?.[1]), pix, imagem: img ? img[1] : null });
    if (out.length >= max) break;
  }
  return out;
}

/**
 * Busca no ML pela extensão.
 * @returns {Promise<{estado:'ok'|'indisponivel'|'bloqueada'|'erro', itens:Array, motivo?:string, url?:string}>}
 */
export async function buscarMlPorTermo(termo, { max = 10, esperaMs = 60000 } = {}) {
  const url = urlBuscaMl(termo);
  if (!url) return { estado: 'erro', itens: [], motivo: 'termo vazio' };
  const porque = motivoIndisponivelPaginasMl('busca');
  if (porque) return { estado: 'indisponivel', itens: [], motivo: porque, url };
  let r = null;
  try { r = await pedirPaginaMl(url, { motivo: 'busca', esperaMs }); } catch (e) { r = null; }
  if (!r) return { estado: 'indisponivel', itens: [], motivo: 'sem resposta da extensão', url };
  if (r.bloqueada) return { estado: 'bloqueada', itens: [], motivo: 'o ML pediu verificação', url };
  const itens = interpretarBuscaMl(r.html, { max });
  if (!itens.length && !RE_CARD_BUSCA_ML.test(r.html || '')) return { estado: 'erro', itens, motivo: 'página sem resultados reconhecíveis', url };
  return { estado: 'ok', itens, url };
}

function apiMlAutorizada() {
  if (!tokAtual()) carregarToken();
  return credenciaisMlOk() && !!tokAtual()?.refresh_token;
}

/**
 * Preco pela API oficial, quando a pagina nao serviu.
 *
 * O que este app consegue ler (medido com o token autorizado):
 *   /products/{MLB}         200  nome, fotos, status do produto de catalogo
 *   /products/{MLB}/items   200  ofertas com price/original_price/frete, na
 *                                ordem do buy box (a 1a e a que a pagina mostra)
 *   /products/{MLBU}/items  200  MESMO endpoint serve o catalogo unificado,
 *                                embora /products/{MLBU} e /user-products/{MLBU}
 *                                respondam 403 — e por isso que a checagem e
 *                                feita em /items, nunca no produto
 *   /items/{id}             403  anuncio de terceiro — em qualquer item
 * Logo: catalogo (/p/MLB) E catalogo unificado (/up/MLBU) tem fallback; so o
 * anuncio classico (produto.mercadolivre.com.br/MLB-...) fica de fora.
 *
 * O id vem da URL (/p/MLB..., /up/MLBU...) ou de opcoes.id: na vitrine o asin
 * salvo de link meli.la costuma ser o id de catalogo, e e o que salva os itens
 * cujo link nem chega a resolver com o antibot.
 *
 * Titulo: /products/{MLBU} e 403, entao no unificado nao ha nome pela API —
 * quem chama usa o nome que ja tinha (vitrine, texto do post).
 */
/**
 * Ids de catalogo que a API pode tentar, deduzidos SEM rede. Serve tanto para
 * o fallback quanto para decidir, antes de qualquer requisicao, se vale a pena
 * abrir a pagina quando o antibot esta ativo.
 */
function idsCatalogoMl(urlResolvida, urlOriginal, opcoes = {}) {
  const daUrl = (String(urlResolvida || '').match(/\/(?:p|up)\/(MLBU?\d{5,})/i) || [])[1]
             || (String(urlOriginal || '').match(/\/(?:p|up)\/(MLBU?\d{5,})/i) || [])[1] || null;
  const dica  = /^MLBU?\d{5,}$/i.test(String(opcoes.id || '')) ? String(opcoes.id).toUpperCase() : null;
  return [...new Set([daUrl, dica].filter(Boolean))];
}

// ── OFERTA SUSPEITA NO CATALOGO (08/10/2026) ────────────────────────────────
// /products/{id}/items lista as ofertas e o pipeline usava a 1a como "o preco
// do produto". Qualquer vendedor pode pendurar um anuncio no catalogo: em
// 07/10 entrou na escada Mor de 5 degraus (MLB41432913) uma oferta de R$ 99,50
// — vendedor com 20 vendas, envio fora do Mercado Envios, sem carrinho — num
// catalogo cujas outras ofertas iam de R$ 245 a R$ 284. A API a devolveu em
// primeiro, o monitor gravou R$ 99,50 na serie e a lista publicou "De 99,50
// Por 89,55 · 63% abaixo do preco das ultimas semanas".
//
// Regra: a oferta que daria o preco e SUSPEITA quando custa menos de 60% da
// mediana das outras ofertas do mesmo catalogo E nao tem lastro:
//   - loja oficial                                   -> confiavel, fim
//   - sem Mercado Envios e sem carrinho              -> suspeita
//   - com Mercado Envios/carrinho, mas vendedor de
//     reputacao vermelha/laranja, sem reputacao ou
//     com poucas vendas (e sem selo MercadoLider)    -> suspeita
// Queda real de loja grande nao cai aqui (as duas quedas de 40%+ medidas no
// mesmo dia eram de loja oficial, com Mercado Envios e preco riscado).
//
// Oferta suspeita NAO vira preco: a divulgacao descarta o produto (o link abre
// o catalogo, e la o comprador pode cair justamente nesse anuncio) e o monitor
// le a proxima oferta confiavel, para a serie seguir com o preco de verdade.
// ML_OFERTA_SUSPEITA=0 desliga; ML_SUSPEITA_RAZAO e ML_SUSPEITA_VENDAS_MIN ajustam.
const SUSPEITA_ML_ATIVA  = String(process.env.ML_OFERTA_SUSPEITA ?? '1') !== '0';
const SUSPEITA_ML_RAZAO  = Number(process.env.ML_SUSPEITA_RAZAO) > 0 ? Number(process.env.ML_SUSPEITA_RAZAO) : 0.6;
const SUSPEITA_ML_VENDAS = Number.isFinite(Number(process.env.ML_SUSPEITA_VENDAS_MIN ?? NaN))
  ? Number(process.env.ML_SUSPEITA_VENDAS_MIN) : 100;

function medianaMl(v) {
  if (!v.length) return null;
  const o = [...v].sort((a, b) => a - b);
  return o.length % 2 ? o[(o.length - 1) / 2] : (o[o.length / 2 - 1] + o[o.length / 2]) / 2;
}

// Reputacao do vendedor: /users/{id} responde 200 para terceiros. So e
// consultada para oferta que ja e ponto fora da curva, e fica 6 h em memoria.
const _repVendedorMl = new Map();   // sellerId -> { em, dados }
async function reputacaoVendedorMl(sellerId) {
  const id = String(sellerId || '');
  if (!/^\d+$/.test(id)) return null;
  const c = _repVendedorMl.get(id);
  if (c && Date.now() - c.em < 6 * 3600000) return c.dados;
  let dados = null;
  try {
    const u = await apiMl('/users/' + id);
    const rep = u?.seller_reputation || {};
    dados = { nivel: rep.level_id || null, selo: rep.power_seller_status || null,
              vendas: Number(rep.transactions?.total) || 0 };
  } catch (e) {
    console.warn('[ML] Reputacao do vendedor ' + id + ' nao lida: ' + e.message);
    return null;                      // falha de rede nao fica em cache
  }
  if (_repVendedorMl.size > 500) _repVendedorMl.clear();
  _repVendedorMl.set(id, { em: Date.now(), dados });
  return dados;
}

/**
 * Julga a oferta `venc` contra as `demais` do mesmo catalogo.
 * Devolve null (confiavel / sem base de comparacao) ou o laudo da suspeita.
 * `opcoes.reputacao` injeta o leitor de reputacao (teste); padrao = API.
 */
export async function avaliarOfertaCatalogoMl(venc, demais, opcoes = {}) {
  if (!SUSPEITA_ML_ATIVA || !venc) return null;
  const preco = Number(venc.price);
  const outros = (demais || []).filter(r => r && r !== venc).map(r => Number(r.price)).filter(v => v > 0);
  if (!(preco > 0) || !outros.length) return null;
  const med = medianaMl(outros);
  if (!(med > 0) || preco >= med * SUSPEITA_ML_RAZAO) return null;
  if (venc.official_store_id) return null;

  const tags = Array.isArray(venc.tags) ? venc.tags : [];
  const mercadoEnvios = String(venc.shipping?.mode || '') === 'me2';
  const carrinho = tags.includes('cart_eligible');
  let motivo = null;
  if (!mercadoEnvios && !carrinho) {
    motivo = 'vendedor sem loja oficial, sem Mercado Envios e sem carrinho';
  } else {
    const ler = typeof opcoes.reputacao === 'function' ? opcoes.reputacao : reputacaoVendedorMl;
    const rep = await ler(venc.seller_id);
    if (rep) {
      if (/^(1_red|2_orange)$/.test(String(rep.nivel || ''))) {
        motivo = 'vendedor com reputacao ' + (rep.nivel === '1_red' ? 'vermelha' : 'laranja');
      } else if (!rep.selo && (!rep.nivel || rep.vendas < SUSPEITA_ML_VENDAS)) {
        motivo = 'vendedor sem lastro (' + rep.vendas + ' venda(s), sem selo MercadoLider)';
      }
    }
  }
  if (!motivo) return null;
  return {
    preco, medianaDemais: Math.round(med * 100) / 100, ofertasDemais: outros.length,
    pctAbaixo: Math.round((1 - preco / med) * 100),
    itemId: venc.item_id || null, vendedor: venc.seller_id ? String(venc.seller_id) : null, motivo,
  };
}

/** Erro marcado: quem chama testa `e.ofertaSuspeita` para nao tentar outro caminho. */
function erroOfertaSuspeitaMl(catalogo, s) {
  const brl = v => 'R$ ' + Number(v).toFixed(2).replace('.', ',');
  const e = new Error('oferta suspeita no catalogo ' + catalogo + ': ' + brl(s.preco) + ' (' + s.pctAbaixo
    + '% abaixo da mediana de ' + brl(s.medianaDemais) + ' das outras ' + s.ofertasDemais + ' oferta(s)) — ' + s.motivo
    + '. Preco nao divulgado');
  e.ofertaSuspeita = { catalogoId: catalogo, ...s };
  return e;
}

/**
 * O item que o LINK aponta — que nem sempre e o vencedor do catalogo.
 *
 * /products/{id}/items devolve as ofertas na ordem do buy box, e o pipeline
 * lia sempre a primeira. So que o link do grupo (e o CTA do perfil social)
 * carrega o anuncio especifico em pdp_filters=item_id%3AMLB... ou wid=MLB...:
 * e esse que a pagina abre e o que o cliente paga. Medido no catalogo da sonda
 * em 11/09: vencedor a R$ 269,00 e nona oferta a R$ 242,42 — o preco divulgado
 * saia R$ 26,58 acima do real, sempre para cima, sempre contra a oferta.
 *
 * Ordem de confianca: o id do card do perfil social (metadata.id, renderizado
 * pelo proprio ML para o item compartilhado) vem antes do id da URL, que pode
 * ter sido colado por terceiro.
 */
function itemAlvoMl(urlResolvida, urlOriginal, opcoes = {}) {
  const doCard = String(opcoes.card?.itemId || '').toUpperCase();
  if (/^MLB\d{6,}$/.test(doCard)) return doCard;
  return itemIdDaUrlCta(urlResolvida) || itemIdDaUrlCta(urlOriginal) || null;
}

async function dadosViaApiMl(urlResolvida, urlOriginal, opcoes = {}) {
  if (!apiMlAutorizada()) return null;
  const candidatos = idsCatalogoMl(urlResolvida, urlOriginal, opcoes);
  if (!candidatos.length) return null;
  const alvo = itemAlvoMl(urlResolvida, urlOriginal, opcoes);

  for (const catalogo of candidatos) {
    let lista;
    // A checagem e sempre em /items: e o unico endpoint que responde 200 tanto
    // para MLB quanto para MLBU. 404 = o id e de anuncio, nao de catalogo.
    try {
      // limit=100, nao 10: o anuncio do link costuma estar fora do topo do buy
      // box (no catalogo da sonda ele era a 9a de 9 ofertas).
      const ofertas = await apiMl('/products/' + encodeURIComponent(catalogo) + '/items?limit=100');
      lista = (ofertas?.results || []).filter(r => Number(r?.price) > 0);
    } catch (e) {
      if (/\b404\b/.test(e.message)) continue;
      if (!e?.bloqueioItems) console.warn('[ML] API oficial /products/' + catalogo + '/items:', e.message);
      return null;
    }
    const escolhido = alvo
      ? lista.find(r => String(r.item_id || '').toUpperCase() === alvo) || null
      : null;
    const venc = escolhido || lista[0] || null;
    if (!venc) {
      console.log('[ML] ' + catalogo + ' — catalogo sem oferta ativa na API oficial');
      return null;
    }

    // Nome e fotos so existem em /products/{MLB}; no unificado da 403. Sem eles
    // o produto ainda sai, com o nome que quem chamou ja tinha.
    let prod = null;
    if (/^MLB\d/i.test(catalogo)) {
      try { prod = await apiMl('/products/' + encodeURIComponent(catalogo)); }
      catch (e) { console.warn('[ML] API oficial /products/' + catalogo + ' (nome):', e.message); }
    }

    // Trilha da categoria: /categories/{id} e publico e responde mesmo quando o
    // produto nao tem nome. Vira a prova de que o titulo tirado do post fala do
    // mesmo produto (ver tituloDoTextoMl) e alimenta o classificador de nicho.
    const trilha = await trilhaDeCategoriaMl(venc.category_id);

    let preco = Number(venc.price);
    let original = Number(venc.original_price) || null;
    let itemId = venc.item_id || null;
    let freteGratis = !!venc.shipping?.free_shipping;
    let fontePreco = FONTE_API;

    // O anuncio do link nao esta no catalogo (saiu do ar, ou o link e de um
    // classico que so o card mostra): entao o preco do vencedor NAO e o deste
    // anuncio. O card do perfil social ja traz o numero do item certo, sem
    // requisicao nova — e ele que vale. O resto (nome, foto, trilha) segue da
    // API, que e melhor fonte para isso.
    const precoCard = Number(opcoes.card?.preco) || null;
    if (!escolhido && precoCard && Math.abs(precoCard - preco) >= 0.01) {
      console.log('[ML] ' + catalogo + ' — item do link (' + (alvo || 'sem id')
        + ') fora do catalogo: preco do card do perfil social R$ ' + precoCard
        + ' no lugar do vencedor R$ ' + preco);
      preco = precoCard;
      original = Number(opcoes.card?.precoDe) || null;
      itemId = opcoes.card?.itemId || itemId;
      freteGratis = !!opcoes.card?.freteGratis;
      fontePreco = FONTE_SOCIAL;
    }

    // Oferta suspeita (ver OFERTA SUSPEITA NO CATALOGO): so julga quando o
    // preco que vai sair e mesmo o desta oferta da API — o do card do perfil
    // social e renderizado pelo proprio ML para o item do link.
    if (fontePreco === FONTE_API) {
      const susp = await avaliarOfertaCatalogoMl(venc, lista);
      if (susp) {
        console.warn('[ML] ' + catalogo + ' — OFERTA SUSPEITA barrada: item ' + susp.itemId + ' a R$ ' + susp.preco
          + ' (' + susp.pctAbaixo + '% abaixo da mediana R$ ' + susp.medianaDemais + ' de ' + susp.ofertasDemais
          + ' oferta(s)) — ' + susp.motivo);
        throw erroOfertaSuspeitaMl(catalogo, susp);
      }
    }

    const precoDe = original && original > preco ? original : null;
    const imagem = (prod?.pictures || []).map(pic => pic?.url).find(Boolean) || null;
    console.log('[ML] ' + catalogo + ' — preco lido pela API oficial (catalogo, ' + lista.length
      + ' oferta(s), ' + (escolhido ? 'item do link ' : 'vencedor ') + itemId + ': R$ ' + preco + ')');
    return {
      titulo: prod?.name || null, preco, precoDe, imagem,
      disponivel: String(prod?.status || 'active') === 'active',
      precoDeFonte: precoDe ? fontePreco : null, precoDeDescartes: [], descontoDeclarado: null,
      marca: (prod?.attributes || []).find(a => a?.id === 'BRAND')?.value_name || '',
      nota: null, avaliacoes: null, vendedor: venc.seller_id ? String(venc.seller_id) : null,
      achouLd: false, trilha, cuponsPagina: [], fonte: fontePreco === FONTE_SOCIAL ? 'api+card' : 'api',
      itemId, catalogoId: catalogo, freteGratis,
    };
  }
  return null;
}

// ── TRILHA DE CATEGORIA PELA API OFICIAL ──────────────────────────────────
// A trilha e o que da confianca ao classificador de nicho: sem ela a etiqueta
// sai so pelo titulo, e cadeirinha de bebe e esmerilhadeira caem no mesmo balde.
// Vinha da pagina do produto; com a pagina bloqueada, vem daqui.
//
// O cache e por categoria, nao por produto: sao poucas dezenas de categorias
// para milhares de produtos, e /categories nunca muda dentro de um dia.
const _cacheTrilha = new Map();

/** Trilha ('Informatica > Monitores > ...') a partir do id de categoria. */
async function trilhaDeCategoriaMl(categoryId) {
  if (!categoryId) return null;
  if (_cacheTrilha.has(categoryId)) return _cacheTrilha.get(categoryId);
  let trilha = null;
  try {
    const cat = await apiMl('/categories/' + encodeURIComponent(categoryId));
    const cam = (cat?.path_from_root || []).map(x => x?.name).filter(Boolean);
    if (cam.length) trilha = cam.join(' > ');
  } catch (e) { console.warn('[ML] API oficial /categories/' + categoryId + ':', e.message); }
  _cacheTrilha.set(categoryId, trilha);
  return trilha;
}

/**
 * Trilha de um ANUNCIO CLASSICO, pelo id de catalogo que o card do perfil
 * social entrega em `product_id`. E o unico caminho que sobrou: /items/{id}
 * responde 403 para anuncio de terceiro e a pagina esta bloqueada. Custa no
 * maximo 2 chamadas a API oficial, e a segunda quase sempre vem do cache.
 */
async function trilhaPorCatalogoMl(catalogoId) {
  const cat = /^MLBU?\d{5,}$/i.test(String(catalogoId || '')) ? String(catalogoId).toUpperCase() : null;
  if (!cat || !apiMlAutorizada()) return null;
  try {
    const r = await apiMl('/products/' + encodeURIComponent(cat) + '/items?limit=1');
    return await trilhaDeCategoriaMl((r?.results || [])[0]?.category_id);
  } catch (e) {
    if (!e?.bloqueioItems) console.warn('[ML] trilha por catalogo ' + cat + ':', e.message);
    return null;
  }
}

/**
 * Ultimo degrau da trilha: anuncio classico que nao pertence a catalogo nenhum
 * (o card vem sem `product_id`). Aqui a categoria e PREDITA pelo proprio ML a
 * partir do titulo, pelo domain_discovery — o mesmo servico que sugere
 * categoria a quem esta anunciando.
 *
 * E predicao, nao a categoria declarada do anuncio, e vai marcada como tal.
 * Um cuidado importante: so vale para titulo vindo do og:title do perfil, que e
 * texto do ML. Predizer a partir de titulo tirado do POST e depois usar essa
 * trilha para validar o mesmo post seria circular — a prova sairia do que ela
 * deveria provar.
 */
async function trilhaPreditaMl(titulo) {
  const t = String(titulo || '').trim();
  if (t.length < 8 || !apiMlAutorizada()) return null;
  try {
    const r = await apiMl('/sites/MLB/domain_discovery/search?limit=1&q=' + encodeURIComponent(t));
    return await trilhaDeCategoriaMl((Array.isArray(r) ? r[0] : null)?.category_id);
  } catch (e) {
    console.warn('[ML] predicao de categoria:', e.message);
    return null;
  }
}

/**
 * Leitura LEVE pela API oficial: so o preco de tabela do catalogo, 1 chamada.
 * E o leitor do monitor de precos — canal oficial, sem antibot, sem cookie.
 * Nao serve para divulgar: nao tem preco em destaque (Pix/saldo MP) nem cupom
 * do anuncio; isso so a pagina (buscarDadosProdutoMl) da.
 * Devolve null quando o id nao e de catalogo (404) ou nao ha oferta ativa;
 * outros erros (429, 5xx, token) sobem para quem chama decidir o fallback.
 */
// Releitura NA HORA DO ENVIO (19/11/2026): o preco que interessa e o da oferta
// que a mensagem divulga (itemId fixado no link), nao o da primeira oferta do
// catalogo. Sem o itemId na lista, vale o menor preco do catalogo — releitura
// nunca pode descartar oferta so porque o ML ordenou outra na frente.
// null = sem catalogo na API (anuncio classico) ou API indisponivel.
export async function precoOfertaCatalogoMl(id, itemId = null) {
  const cat = /^MLBU?\d{5,}$/i.test(String(id || '')) ? String(id).toUpperCase() : null;
  if (!cat || !apiMlAutorizada()) return null;
  let ofertas;
  try { ofertas = await apiMl('/products/' + encodeURIComponent(cat) + '/items?limit=50'); }
  catch (e) {
    if (/\b404\b/.test(e.message) || e?.bloqueioItems) return null;
    throw e;
  }
  const lista = (ofertas?.results || []).filter(r => Number(r?.price) > 0);
  if (!lista.length) return { preco: null, semOferta: true, catalogoId: cat };
  const doItem = itemId ? lista.find(r => String(r.item_id || '').toUpperCase() === String(itemId).toUpperCase()) : null;
  const ref = doItem || lista.reduce((a, b) => (Number(b.price) < Number(a.price) ? b : a));
  return { preco: Number(ref.price), itemId: ref.item_id || null, doItem: !!doItem, catalogoId: cat };
}

export async function precoCatalogoApiMl(id) {
  // MLBU (catalogo unificado) tambem serve: /products/{MLBU}/items responde 200.
  const cat = /^MLBU?\d{5,}$/i.test(String(id || '')) ? String(id).toUpperCase() : null;
  if (!cat || !apiMlAutorizada()) return null;
  let ofertas;
  // limit=20 (era 1): a 1a oferta sozinha nao diz se e ponto fora da curva. E a
  // mesma chamada de antes, so com as vizinhas para comparar.
  try { ofertas = await apiMl('/products/' + encodeURIComponent(cat) + '/items?limit=20'); }
  catch (e) {
    if (/\b404\b/.test(e.message)) return null;      // id de anuncio, nao de catalogo
    if (e?.bloqueioItems) return null;                // API fechada: segue pela pagina
    throw e;
  }
  let resto = (ofertas?.results || []).filter(r => Number(r?.price) > 0);
  // Oferta suspeita nao entra na serie: pula para a proxima confiavel (ate 3
  // saltos). A primeira descartada viaja no retorno para o monitor expurgar
  // leituras antigas que ja tenham gravado esse preco.
  let descartada = null, venc = null;
  for (let salto = 0; salto <= 3 && resto.length; salto++) {
    const susp = await avaliarOfertaCatalogoMl(resto[0], resto.slice(1));
    if (!susp) { venc = resto[0]; break; }
    console.warn('[ML] ' + cat + ' — oferta suspeita ignorada na leitura do monitor: item ' + susp.itemId
      + ' a R$ ' + susp.preco + ' (' + susp.pctAbaixo + '% abaixo da mediana R$ ' + susp.medianaDemais + ') — ' + susp.motivo);
    if (!descartada) descartada = { catalogoId: cat, ...susp };
    resto = resto.slice(1);
  }
  if (!venc) {
    // Quatro suspeitas em fila: catalogo tomado, nao ha preco confiavel para ler.
    if (descartada) throw erroOfertaSuspeitaMl(cat, descartada);
    return null;
  }
  const preco = Number(venc.price);
  const original = Number(venc.original_price) || null;
  return {
    preco, precoDe: original && original > preco ? original : null, disponivel: true,
    itemId: venc.item_id || null, catalogoId: cat,
    freteGratis: !!venc.shipping?.free_shipping, fonte: 'api',
    ofertaSuspeita: descartada,
  };
}

/**
 * Este item tem preco pela API OFICIAL, ou vai depender do card do perfil?
 *
 * Sob ML_SO_API a pagina nao e aberta, entao a API so cobre catalogo (/p/MLB e
 * /up/MLBU). Anuncio classico fica fora dela — mas desde 29/08 isso deixou de
 * significar "pulado": montarOfertasMlVitrine gera o nosso link de afiliado e
 * le o preco no card do NOSSO perfil social.
 *
 * Ou seja, este teste virou um aviso de PROCEDENCIA, nao de descarte: diz quais
 * itens vao pelo caminho mais longo (uma requisicao a mais, e dependente de o
 * produto ser elegivel ao programa de afiliados). Nao ha como confirmar o
 * caminho longo aqui sem gerar link de afiliado — e gerar link para um item que
 * talvez nem seja disparado queimaria a etiqueta de nicho dele.
 *
 * Erro de rede/429/token NAO acusa o item: melhor deixar passar do que assustar
 * o operador por soluco de infra.
 *
 * @returns {{coberto:boolean, motivo:string|null}}
 */
// ── CATALOGO SEM OFERTA (24/10/2026) ────────────────────────────────────
// /products/{id}/items em 404 (ou vazio) com /products/{id} em 200 = o
// catalogo existe, mas ninguem vende: a pagina diz "Este produto esta
// indisponivel no momento" (trena Bosch MLB26481655). Ate aqui o pipeline
// caia no card do nosso perfil social, que devolve um preco antigo (R$ 2.012)
// e fazia o produto parecer vendavel. Id de anuncio da 404 em /products e
// nao entra aqui. Devolve true so quando a API confirma as duas pontas.
const _cacheSemOferta = new Map();          // id -> { v, em }
const SEM_OFERTA_TTL_MS = 30 * 60 * 1000;

export function idCatalogoMl(asin, url) {
  const daUrl = (String(url || '').match(/\/p\/(MLB\d{5,})/i) || [])[1];
  if (daUrl) return daUrl.toUpperCase();
  return /^MLB\d{5,}$/i.test(String(asin || '')) && !/\/MLB-?\d/i.test(String(url || ''))
    ? String(asin).toUpperCase() : null;
}

export async function catalogoSemOfertaMl(id) {
  const cat = /^MLB\d{5,}$/i.test(String(id || '')) ? String(id).toUpperCase() : null;
  if (!cat || !apiMlAutorizada()) return false;
  const c = _cacheSemOferta.get(cat);
  if (c && Date.now() - c.em < SEM_OFERTA_TTL_MS) return c.v;
  let semOferta = false;
  try {
    let vazio = false;
    try {
      const of = await apiMl('/products/' + encodeURIComponent(cat) + '/items?limit=5');
      vazio = !(of?.results || []).some(r => Number(r?.price) > 0);
    } catch (e) {
      if (!/\b404\b/.test(e.message)) throw e;
      vazio = true;
    }
    if (vazio) {
      try { const prod = await apiMl('/products/' + encodeURIComponent(cat)); semOferta = !!prod?.id; }
      catch (e) { if (!/\b404\b/.test(e.message)) throw e; }
    }
  } catch (e) {
    if (!e?.bloqueioItems) console.warn('[ML] conferencia de oferta do catalogo ' + cat + ' falhou:', e.message);
    return false;                           // soluco de infra nao derruba o item
  }
  _cacheSemOferta.set(cat, { v: semOferta, em: Date.now() });
  return semOferta;
}

export async function coberturaApiMl(asin, url) {
  if (!ML_SO_API) return { coberto: true, motivo: null };
  if (!apiMlAutorizada())
    return { coberto: false, motivo: 'API oficial do ML nao autorizada — conecte em /ml/conectar' };
  const candidatos = idsCatalogoMl(url, url, { id: asin });
  if (!candidatos.length)
    return { coberto: false, motivo: 'anuncio classico: a URL nao tem id de catalogo (/p/MLB ou /up/MLBU). '
                                   + 'O preco vai ser lido do card do nosso perfil social no disparo' };
  for (const cat of candidatos) {
    try { if (await precoCatalogoApiMl(cat)) return { coberto: true, motivo: null }; }
    catch (e) { return { coberto: true, motivo: null }; }
  }
  for (const cat of candidatos) {
    if (await catalogoSemOfertaMl(cat))
      return { coberto: false, semOferta: true,
               motivo: 'catalogo sem oferta ativa: indisponivel na loja — vai ser pulado no disparo' };
  }
  return { coberto: false,
           motivo: 'anuncio classico: a API oficial nao cobre (so catalogo /p/ ou /up/). '
                 + 'O preco vai ser lido do card do nosso perfil social no disparo' };
}

// ── TITULO A PARTIR DO TEXTO DO POST ────────────────────────────────────
// Quando a leitura vem da API e o produto e catalogo unificado (/up/MLBU), nao
// ha nome: /products/{MLBU} e /items/{id} respondem 403, /reviews aponta para
// um product que da 404 e a descricao (/items/{id}/description) e texto de
// marketing — comeca com "Apresentamos o...", "Distribuido por..." ou
// "FUNCOES:", dependendo do vendedor. Sobra o texto do post.
//
// So que a primeira linha do post costuma ser gatilho ("CORRE QUE ACABA"),
// preco ou nome do grupo. Publicar isso como nome do produto seria pior que
// nao ter nome, entao aqui nenhuma linha e aceita por ser a primeira: cada
// candidata precisa PROVAR que descreve o produto, batendo com a trilha de
// categoria que a API devolveu. Sem prova, quem chama descarta a oferta.

const RE_GATILHO = /\b(corre|corram|voando|acaba|acabou|ultim[ao]s?|imperd[ií]vel|relampago|rel[âa]mpago|aproveit|barbada|achad[oi]nh?[oa]|promo(cao|ção)?|oferta|desconto|cupom|frete|gr[áa]tis|menor pre[çc]o|pre[çc]o|so hoje|s[óo] hoje|link na|clica|clique|compre|garanta|confira|olha (isso|essa)|que isso|absurdo|barato)\b/i;
const RE_SO_SIMBOLO = /^[\s\p{Extended_Pictographic}\p{Emoji_Presentation}\W\d]+$/u;

/** Linhas do texto que sao candidatas a nome de produto, na ordem do post. */
function candidatasTituloMl(texto) {
  return String(texto || '')
    .split(/\r?\n/)
    .map(l => l
      .replace(/https?:\/\/\S+/gi, ' ')                       // link
      .replace(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}]/gu, ' ') // emoji
      .replace(/[*_~`]/g, ' ')                                  // markdown do WhatsApp
      .replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .filter(l => {
      const palavras = l.split(' ').filter(w => w.length > 1);
      if (palavras.length < 3 || palavras.length > 20) return false;  // nome de produto tem corpo
      if (l.length < 12 || l.length > 140) return false;
      if (RE_SO_SIMBOLO.test(l)) return false;
      if (/^r\$|\br\$\s*\d/i.test(l)) return false;             // linha de preco
      if (/^(cupom|codigo|c[óo]digo|use|valor|por apenas|de:|por:)\b/i.test(l)) return false;
      if (RE_GATILHO.test(l)) return false;                       // gatilho de venda
      const maiusc = (l.match(/[A-ZÁÉÍÓÚÂÊÔÃÕÇ]/g) || []).length;
      const letras = (l.match(/[a-zA-ZÁÉÍÓÚÂÊÔÃÕÇáéíóúâêôãõç]/g) || []).length;
      if (letras && maiusc / letras > 0.7) return false;          // GRITO EM CAIXA ALTA
      return true;
    });
}

/**
 * Escolhe do texto do post uma linha que comprovadamente nomeia o produto.
 *
 * A prova e o classificador (categorizador.js, sem rede): a linha tem que cair
 * na MESMA categoria em que a trilha da API cai. "Tenis Masculino Duramo Rc2
 * Adidas" e "Calcados, Roupas e Bolsas > Calcados > Tenis" batem em moda;
 * "CORRE QUE ACABA" nao classifica em lugar nenhum e e recusado.
 *
 * @returns {{titulo:string, sinal:string}|null}  null = nao deu para provar.
 */
export function tituloDoTextoMl(texto, trilha) {
  const candidatas = candidatasTituloMl(texto);
  if (!candidatas.length) return null;

  const alvo = trilha ? classificarProduto({ titulo: null, trilha }) : null;
  const catAlvo = (alvo && categoriaConfiavel(alvo)) ? alvo.categoria : null;

  for (const linha of candidatas) {
    const cls = classificarProduto({ titulo: linha, loja: 'Mercado Livre' });
    if (!categoriaConfiavel(cls)) continue;
    // Sem categoria pela trilha nao ha com o que confrontar: a linha classificar
    // sozinha nao prova que e ESTE produto, so que parece produto. Recusa.
    if (!catAlvo) continue;
    if (cls.categoria !== catAlvo) continue;
    return { titulo: linha, sinal: 'categoria:' + catAlvo + ' (' + (cls.sinal || '?') + ')' };
  }
  // Rede de seguranca: prateleira sem palavra-chave na taxonomia (ex.: moveis
  // em Casa e Limpeza) fazia todo post ser recusado. A linha que cita o ultimo
  // nivel da trilha ("Sofa ..." x "... > Sofas") tambem prova que e o produto.
  for (const linha of candidatas) {
    const palavra = palavraDaTrilhaNoTexto(linha, trilha);
    if (palavra) return { titulo: linha, sinal: 'trilha-cita:' + palavra };
  }
  return null;
}

// ── SONDA DA PAGINA DE PRODUTO ───────────────────────────────────────────
// Complemento de verificarTokenAff: o linkbuilder pode seguir respondendo
// enquanto o antibot barra toda pagina de produto — foi o cenario de 25/08.
let _saudePagina = { ok: null, verificadoEm: null, url: null, erro: null, avisado: false };
export function saudePaginaMl() { return { ..._saudePagina, antibot: estadoAntibotMl() }; }

/**
 * Abre uma pagina de produto com o cookie e diz se o antibot barrou.
 * @param {function} aoBloquear  avisa o operador uma vez por bloqueio; rearma
 *                               quando a pagina volta a abrir.
 */
export async function verificarPaginaProdutoMl(urlTeste, aoBloquear) {
  // UNICA leitura de pagina publica que sobrevive ao ML_SO_API, e de proposito:
  // sem ela nao ha como saber que o bloqueio saiu — o pipeline inteiro passou a
  // ignorar a pagina, entao ninguem mais tropecaria na liberacao. Uma requisicao
  // por dia e ruido desprezivel perto do que o radar fazia (~4 por produto).
  // A cadencia real e garantida por quem chama (rotinaSondaPaginaMl), que trava
  // o intervalo em disco: so o setInterval nao bastava, porque a sonda tambem
  // dispara no boot e o Railway reinicia a cada commit.
  //
  // Desde 27/10/2026 a sonda vai pelo Chrome do operador quando a extensao esta
  // online (e o canal que o pipeline usa de verdade); o Railway so sonda quando
  // ela esta fora — e so nesse caso o diagnostico de antibot do Railway muda.
  const cookie = cookieAff();
  if (!cookie || !urlTeste) return _saudePagina;
  try {
    let res, html, fonte;
    const pag = await paginaPelaExtensaoMlBruta(urlTeste);
    if (pag) {
      fonte = 'extensao';
      res = { ok: pag.ok, url: pag.urlFinal, status: pag.status };
      html = pag.html;
    } else {
      fonte = 'railway';
      res = await fetch(urlTeste, {
        headers: {
          'Cookie': cookie,
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36',
          'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'Accept-Language': 'pt-BR,pt;q=0.9',
        },
        redirect: 'follow',
        signal: AbortSignal.timeout(25000),
      });
      html = await res.text();
    }
    const bloqueado = paginaMlBloqueada(res, html, extrairLdProduto(html));
    const antes = _saudePagina.ok;
    _saudePagina = {
      ok: res.ok && !bloqueado,
      verificadoEm: new Date().toISOString(),
      url: urlTeste,
      fonte,
      erro: bloqueado ? ERRO_ANTIBOT_ML : (res.ok ? null : 'HTTP ' + res.status),
      avisado: bloqueado ? _saudePagina.avisado : false,
    };
    if (fonte === 'railway') { if (bloqueado) registrarAntibotMl(urlTeste); else registrarPaginaMlOk(); }
    if (bloqueado && !_saudePagina.avisado && typeof aoBloquear === 'function') {
      _saudePagina.avisado = true;
      await aoBloquear('sonda periodica em ' + urlTeste);
    }
    if (!bloqueado && antes === false) console.log('[ML] Sonda: pagina de produto voltou a abrir.');
    return _saudePagina;
  } catch (e) {
    _saudePagina = { ..._saudePagina, ok: false, verificadoEm: new Date().toISOString(), url: urlTeste, erro: e.message };
    return _saudePagina;
  }
}

/**
 * Busca a pagina do produto com o cookie e extrai o que der.
 * @param {object} [opcoes.id]  MLB do anuncio, quando quem chama ja o tem
 *   (vitrine, monitor): e o que permite o fallback pela API em URL /up/MLBU.
 */
/**
 * Card do perfil social no mesmo formato que a leitura de pagina e a da API
 * oficial devolvem. Sem cupom do anuncio — esse so a pagina declara; o cupom
 * citado no post continua sendo casado com a base por melhorCupom().
 */
async function dadosDoCardSocial(card) {
  // O card nao traz categoria, mas traz o id de catalogo — e por ele a API
  // oficial devolve a trilha sem tocar em pagina nenhuma. Anuncio fora de
  // catalogo nao tem esse id: sobra a predicao pelo titulo.
  let trilha = await trilhaPorCatalogoMl(card.catalogoId);
  let trilhaFonte = trilha ? 'catalogo' : null;
  if (!trilha && card.titulo) {
    trilha = await trilhaPreditaMl(card.titulo);
    if (trilha) {
      trilhaFonte = 'predicao';
      console.log('[ML] trilha predita pelo titulo: ' + trilha);
    }
  }
  return {
    trilhaFonte,
    titulo: card.titulo ? decodificarEntidades(card.titulo) : null,
    preco: card.preco,
    precoDe: card.precoDe || null,
    imagem: card.imagem || null,
    disponivel: true,
    precoDeFonte: card.precoDe ? FONTE_SOCIAL : null,
    precoDeDescartes: [], descontoDeclarado: null,
    marca: '', nota: null, avaliacoes: null, vendedor: null,
    achouLd: false, trilha, cuponsPagina: [],
    freteGratis: !!card.freteGratis,
    catalogoId: card.catalogoId || null,
    fonte: 'perfil-social',
  };
}

export async function buscarDadosProdutoMl(url, opcoes = {}) {
  const cookie = cookieAff();
  if (!cookie) throw new Error('ML_AFF_TOKEN nao configurado');
  // Aceita pagina de produto, encurtador e perfil de afiliado.
  let alvoUrl = url;
  try { alvoUrl = await resolverLinkMl(url); } catch (e) { /* segue com a original */ }

  // ── BLOQUEIO ATIVO: nao insistir na pagina ──────────────────────────────
  // Bater na pagina a cada produto capturado so para descobrir o que a sonda
  // ja sabe alimenta o proprio bloqueio: sao dezenas de requisicoes recusadas
  // por dia, exatamente o padrao que o antibot mede. Enquanto o bloqueio
  // estiver ativo, quem sonda e SO verificarPaginaProdutoMl, uma vez por dia,
  // com uma requisicao. O resto vai direto para a API oficial; o que a API nao
  // cobre falha rapido, sem tocar no endereco bloqueado. Assim que a sonda
  // conseguir abrir uma pagina, o bloqueio e dado por encerrado e este desvio
  // deixa de valer sozinho, sem ninguem precisar reativar nada.
  // Com ML_SO_API o desvio nao depende do antibot estar confirmado: a pagina
  // simplesmente nao e aberta, nunca. Antes o desvio so valia com bloqueio ja
  // ativo — ou seja, so parava de bater DEPOIS de ja ter apanhado. Era essa
  // janela que renovava o bloqueio a cada leva de produtos.
  if (ML_SO_API || (estadoAntibotMl().confirmadoAgora && !opcoes.forcarPagina)) {
    // Pagina pelo Chrome do operador, em paralelo com a API: a API continua
    // sendo a fonte do preco de catalogo (passa pela regra de oferta suspeita);
    // a pagina acrescenta o que so ela tem — cupom declarado no anuncio e o
    // "De" — e vira a fonte inteira para anuncio classico, que a API nao cobre.
    const pagPromessa = opcoes.semPagina ? Promise.resolve(null) : paginaPelaExtensaoMl(alvoUrl, opcoes.motivoPagina || 'leitura');
    const viaApi = await dadosViaApiMl(alvoUrl, url, opcoes);
    const pag = await pagPromessa;
    if (viaApi) {
      if (pag) {
        const cuponsPagina = extrairCupomMl(pag.html);
        if (cuponsPagina.length) console.log('[ML] ' + (idDeUrl(alvoUrl) || alvoUrl) + ' — ' + cuponsPagina.length + ' cupom(ns) declarado(s) na pagina (via extensao)');
        viaApi.cuponsPagina = cuponsPagina;
        viaApi.fontePagina = 'extensao';
        if (!viaApi.precoDe && viaApi.preco) {
          const ld = extrairLdProduto(pag.html);
          const pgApi = precosPaginaMl(pag.html);
          const resolvido = resolverPrecoDe({
            preco: viaApi.preco, descontoDeclarado: descontoDeclaradoNoHtml(pag.html),
            precosConferencia: pgApi ? [pgApi.preco, pgApi.precoPix].filter(Boolean) : undefined,
            rotulo: idDeUrl(alvoUrl) || 'ML',
            candidatos: [
              { fonte: FONTE_LDJSON, valor: precoDeDoLd(ld) },
              { fonte: FONTE_ESTADO, valor: precoDeDoEstado(pag.html) },
              { fonte: FONTE_DOM,    valor: precoDeDoDom(pag.html) },
            ],
          });
          if (resolvido.precoDe) { viaApi.precoDe = resolvido.precoDe; viaApi.precoDeFonte = resolvido.fonte; }
        }
      }
      return { ...viaApi, bloqueado: estadoAntibotMl().confirmadoAgora, urlFinal: alvoUrl };
    }
    if (pag) {
      console.log('[ML] ' + (idDeUrl(alvoUrl) || alvoUrl) + ' — anuncio fora da API: pagina lida pela extensao');
      return { ...(await interpretarPaginaProdutoMl(pag, alvoUrl, url, opcoes)), fontePagina: 'extensao',
               bloqueado: estadoAntibotMl().confirmadoAgora };
    }
    // Anuncio classico: a API nao cobre e a pagina nao sera aberta. Sobra o card
    // que o perfil social ja entregou na leitura anterior — preco renderizado
    // pelo proprio ML, sem requisicao nova e sem depender do texto do post.
    if (opcoes.card?.preco) {
      console.log('[ML] ' + (idDeUrl(alvoUrl) || alvoUrl) + ' — preco do card do perfil social: R$ '
        + opcoes.card.preco);
      return { ...(await dadosDoCardSocial(opcoes.card)), urlFinal: alvoUrl,
               bloqueado: estadoAntibotMl().confirmadoAgora };
    }
    if (ML_SO_API) {
      throw new Error(ERRO_SO_API + (apiMlAutorizada()
        ? ' — e a API oficial nao cobre este anuncio (so catalogo /p/ ou /up/)'
        : ' — e a API oficial nao esta autorizada; conecte em /ml/conectar'));
    }
    throw new Error(ERRO_ANTIBOT_ML + (apiMlAutorizada()
      ? ' — API oficial nao cobre este anuncio (so catalogo /p/ ou /up/)'
      : ' — autorize a API oficial em /ml/conectar para o fallback'));
  }

  const res = await fetch(alvoUrl, {
    headers: {
      'Cookie': cookie,
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36',
      'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'pt-BR,pt;q=0.9',
    },
    redirect: 'follow',
    signal: AbortSignal.timeout(25000),
  });
  if (!res.ok) throw new Error('pagina do produto respondeu HTTP ' + res.status);
  const html = await res.text();
  return interpretarPaginaProdutoMl({ html, urlFinal: res.url || alvoUrl, ok: res.ok, origem: 'railway' }, alvoUrl, url, opcoes);
}

// ── PAGINA PELO CHROME DO OPERADOR (paginas-ml.js, desde 27/10/2026) ──────
// Com ML_SO_API o Railway nunca abre a pagina; o que abre e o fetch() da
// extensao Captura Tica, sem cookie, de IP residencial. Devolve o HTML bom
// ou null (extensao offline, freio ativo, sem resposta, tela antibot) — e
// null nunca e erro: o pipeline segue pela API e pelo card do perfil social.
/** Como paginaPelaExtensaoMl, mas devolve tambem a tela antibot (a sonda precisa ve-la). */
async function paginaPelaExtensaoMlBruta(alvoUrl) {
  if (!extensaoPaginasOnline()) return null;
  try {
    const r = await pedirPaginaMl(alvoUrl, { motivo: 'sonda' });
    if (!r) return null;
    return { html: r.html, urlFinal: r.url || alvoUrl, ok: !r.status || r.status < 400, status: r.status, bloqueada: r.bloqueada, origem: 'extensao' };
  } catch (e) { return null; }
}

// Alertas de preco leem em segundo plano: esperam ate 75 s na fila da extensao
// (25/11/2026 — com a API de ofertas fechada, a fila cresceu e os 20 s padrao
// viravam "sem resposta no prazo" em boa parte das leituras dos alertas).
// 'avisos-envio' (27/11/2026): releitura da loja na hora de mandar o aviso. Pede
// pagina nova (fora do reuso de 30 min) e espera o mesmo prazo dos alertas — com
// os 20 s da leitura comum, a extensao ocupada devolvia null e o aviso caia em
// "leitura de pagina do ML desativada" (AV44, AV51, AV61 em 27/11).
const _ESPERA_AVISOS = Number(process.env.ML_PAGINA_ESPERA_AVISOS_MS || 75000);
const ESPERA_PAGINA_POR_MOTIVO = { avisos: _ESPERA_AVISOS, 'avisos-envio': _ESPERA_AVISOS };
async function paginaPelaExtensaoMl(alvoUrl, motivo = 'leitura') {
  if (!extensaoPaginasOnline()) return null;
  try {
    const r = await pedirPaginaMl(alvoUrl, ESPERA_PAGINA_POR_MOTIVO[motivo] ? { motivo, esperaMs: ESPERA_PAGINA_POR_MOTIVO[motivo] } : { motivo });
    if (!r) return null;
    if (r.bloqueada) {
      console.warn('[ML] Pagina pela extensao veio bloqueada (antibot no Chrome do operador): ' + alvoUrl);
      return null;
    }
    return { html: r.html, urlFinal: r.url || alvoUrl, ok: !r.status || r.status < 400, origem: 'extensao' };
  } catch (e) {
    console.warn('[ML] Pagina pela extensao falhou (' + e.message + '): ' + alvoUrl);
    return null;
  }
}

/**
 * Le a pagina de produto ja baixada (pelo Railway ou pela extensao).
 * O bloco de antibot so conta para o diagnostico do Railway: a extensao tem
 * contadores proprios em paginas-ml.js.
 */
async function interpretarPaginaProdutoMl(pag, alvoUrl, url, opcoes = {}) {
  const html = pag.html;
  const doRailway = pag.origem !== 'extensao';
  const ld = extrairLdProduto(html);

  // Tela antibot no lugar da pagina: nomeia o bloqueio e tenta a API oficial.
  // Sem API autorizada, o erro diz o que fazer — melhor que "sem preco".
  if (paginaMlBloqueada({ url: pag.urlFinal, ok: pag.ok }, html, ld)) {
    if (doRailway) registrarAntibotMl(alvoUrl);
    const viaApi = await dadosViaApiMl(alvoUrl, url, opcoes);
    if (viaApi) return { ...viaApi, bloqueado: true, urlFinal: alvoUrl };
    throw new Error(ERRO_ANTIBOT_ML + (apiMlAutorizada()
      ? ' — API oficial nao cobre este anuncio (so catalogo /p/ ou /up/)'
      : ' — autorize a API oficial em /ml/conectar para o fallback'));
  }
  if (doRailway) registrarPaginaMlOk();

  const oferta = ld?.offers
    ? (Array.isArray(ld.offers) ? ld.offers[0] : ld.offers)
    : null;

  let preco = Number(oferta?.price ?? oferta?.lowPrice) || null;

  // Pagina abriu mas o JSON-LD nao trouxe preco (layout novo, anuncio pausado,
  // sem oferta): a API oficial responde o que a pagina calou, inclusive o
  // status — "pausado ou sem estoque" e mais util que "sem preco na pagina".
  if (!preco) {
    const viaApi = await dadosViaApiMl(alvoUrl, url, opcoes);
    if (viaApi) return { ...viaApi, urlFinal: alvoUrl };
  }

  // Estado da pagina (07/12/2026, precosPaginaMl): preco quando o JSON-LD e
  // ProductGroup sem oferta, precos alternativos para a conferencia do "De" e o
  // riscado do proprio anuncio.
  const pg = precosPaginaMl(html);
  if (!preco && pg?.precoDestaque) {
    preco = pg.precoDestaque;
    console.log('[ML] ' + (idDeUrl(alvoUrl) || alvoUrl) + ' — preco lido do estado da pagina (JSON-LD sem oferta): R$ ' + preco + ' [' + pg.fonte + ']');
  }

  const titulo = ld?.name || metaConteudo(html, 'og:title') || null;
  const imagem = (Array.isArray(ld?.image) ? ld.image[0] : ld?.image) || metaConteudo(html, 'og:image') || null;

  // O "de" passa pela cascata unica de fontes (preco-de.js): API oficial,
  // JSON-LD, JSON embutido na pagina e, so como ultimo recurso, o bloco
  // riscado do DOM. Cada candidata e conferida contra o preco atual e contra
  // o percentual que a propria pagina anuncia ("28% OFF").
  //
  // O regex anterior lia "original_price": 33.61 e removia o ponto achando que
  // era separador de milhar — virava 3361, a trava de 5x descartava e a oferta
  // saia sem "De:" com o valor cheio a vista na pagina.
  const idProduto = idDeUrl(alvoUrl);
  const descontoDeclarado = descontoDeclaradoNoHtml(html);
  // Com o componente principal de preco achado, ele decide se ha riscado: as
  // leituras genericas (precoDeDoEstado/precoDeDoDom) ficam de fora porque
  // pescam o "De" do bloco de recomendados quando o anuncio nao tem riscado.
  const candidatosDe = pg?.temComponente
    ? [
        { fonte: FONTE_API,    valor: await precoDeApiMl(idProduto) },
        { fonte: FONTE_LDJSON, valor: precoDeDoLd(ld) },
        { fonte: FONTE_ESTADO, valor: pg.precoDe },
      ]
    : [
        { fonte: FONTE_API,    valor: await precoDeApiMl(idProduto) },
        { fonte: FONTE_LDJSON, valor: precoDeDoLd(ld) },
        { fonte: FONTE_ESTADO, valor: pg?.precoDe },
        { fonte: FONTE_ESTADO, valor: precoDeDoEstado(html) },
        { fonte: FONTE_DOM,    valor: precoDeDoDom(html) },
      ];
  const resolvido = resolverPrecoDe({
    preco,
    descontoDeclarado,
    precosConferencia: pg ? [pg.preco, pg.precoPix].filter(Boolean) : undefined,
    rotulo: idProduto || 'ML',
    candidatos: candidatosDe,
  });
  const precoDe = resolvido.precoDe;

  const disponivel = !/OutOfStock|Sem estoque|Publicação pausada/i.test(
    (oferta?.availability || '') + html.slice(0, 60000));

  return {
    titulo, preco, precoDe, imagem, disponivel,
    urlFinal: alvoUrl,            // pagina do produto ja resolvida (link curto -> canonica)
    precoDeFonte: resolvido.fonte,
    precoDeDescartes: resolvido.descartes,
    descontoDeclarado,
    // Informativos (07/12/2026): Pix x outros meios lidos do estado da pagina.
    precoPix: pg?.precoPix || null,
    pixPct: pg?.pixPct || null,
    precoOutrosMeios: pg?.preco || null,
    marca: ld?.brand?.name || '',
    nota: Number(ld?.aggregateRating?.ratingValue) || null,
    avaliacoes: Number(ld?.aggregateRating?.reviewCount) || null,
    vendedor: oferta?.seller?.name || null,
    achouLd: !!ld,
    // Trilha de categoria: alimenta o cache do classificador (categorizador.js),
    // elevando o ML ao mesmo nivel de confianca que a Amazon ja tinha.
    trilha: extrairTrilhaMl(html),
    // Cupons que o proprio anuncio declara. O ML ja resolveu categoria,
    // vendedor, minimo e teto para ESTE item — coisa que a base nao modela.
    cuponsPagina: extrairCupomMl(html),
  };
}

/**
 * Gera links de afiliado em lote pelo painel. Uma chamada resolve varias URLs.
 * error_code 111 = produto fora do programa (nao e falha nossa).
 */
async function chamarCreateLink(urls, tag) {
  const r = await chamarAff('https://www.mercadolivre.com.br/affiliate-program/api/v2/affiliates/createLink', {
    method: 'POST',
    body: JSON.stringify({ urls, tag }),
    headers: {
      'Origin': 'https://www.mercadolivre.com.br',
      'Referer': 'https://www.mercadolivre.com.br/afiliados/linkbuilder',
    },
  });
  if (!r.ok || typeof r.corpo !== 'object') throw new Error('createLink respondeu HTTP ' + r.status);
  return r.corpo.urls || [];
}

// ── ETIQUETA POR NICHO DO GRUPO (16/12/2026) ──────────────────────────────
// O link curto (meli.la) sai uma vez por oferta, com a etiqueta da CATEGORIA do
// produto. Na hora do envio a um grupo do TSP, linkMlDoNicho troca esse link
// por uma variante gerada com a etiqueta do NICHO do grupo (grupogeral,
// grupobebidas, grupoferramentas, grupobaby, grupocafes — esta desde
// 18/12/2026), para o painel de afiliados dizer
// de qual grupo veio a venda. O grupo so-cupons nao tem etiqueta: link original.
// A URL de origem vem do mapa meli.la -> {origem}, preenchido dentro de
// gerarLinksAfiliadoMl (cobre todos os chamadores; so link de produto). Fica em
// memoria: link gerado antes de um deploy sai com o link original.
// Regras duras: nunca derruba nem atrasa o envio. Link fora do mapa, nicho sem
// etiqueta, erro (inclusive 109) ou demora acima de 4 s = link ORIGINAL — nunca
// a tag da conta, para nao perder a etiqueta de categoria que o original tem.
// Disjuntor: 5 falhas seguidas pausam novas chamadas por 30 min (createLink e
// pagina logada; nao pressionar se o ML comecar a recusar). Desliga sem deploy
// com ML_TAG_NICHO=0.
export const ETIQUETAS_ML_NICHO = {
  geral: 'grupogeral', bebidas: 'grupobebidas', ferramentas: 'grupoferramentas', babykids: 'grupobaby',
  cafe: 'grupocafes',   // etiqueta criada pelo dono no ML em 18/12/2026
};
const RE_HOST_ML_NICHO = /(^|\.)meli\.la$|(^|\.)mercadolivre\.com(\.br)?$/i;
const ORIGENS_ML_MAX = 3000;
const _origemDoLinkMl = new Map();   // linkCurto -> { origem }

export function tagNichoMlAtivo() {
  return String(process.env.ML_TAG_NICHO ?? '1').trim() !== '0';
}

export function registrarOrigemMl(linkCurto, origem) {
  if (!linkCurto || !origem) return;
  if (!/^https?:\/\//i.test(String(origem)) || !idProdutoMl(origem)) return;   // so link de produto
  const k = String(linkCurto);
  _origemDoLinkMl.delete(k);
  _origemDoLinkMl.set(k, { origem: String(origem) });
  while (_origemDoLinkMl.size > ORIGENS_ML_MAX) _origemDoLinkMl.delete(_origemDoLinkMl.keys().next().value);
}

/**
 * Fabrica do resolvedor (injetavel para teste). Devolve
 * async (linkCurto, nicho) => link, que NUNCA lanca e sempre devolve um link:
 * a variante do nicho quando der, senao o proprio linkCurto.
 *   gerar(origem, etiqueta) -> Promise<string|null>   (createLink com a etiqueta)
 *   origemDe(linkCurto)     -> {origem}|null
 *   ativo()                 -> boolean                 (ML_TAG_NICHO)
 */
export function criarResolvedorNichoMl({
  gerar, origemDe, ativo = () => true, agora = () => Date.now(),
  limiteMs = 4000, negativoMs = 10 * 60 * 1000, max = 3000,
  falhasMax = 5, pausaMs = 30 * 60 * 1000,
} = {}) {
  const cache = new Map();   // chave -> { link } | { falhaAte }
  const emVoo = new Map();   // chave -> Promise<string|null>
  let falhasSeguidas = 0, pausaAte = 0;
  const guardar = (k, v) => {
    cache.delete(k); cache.set(k, v);
    while (cache.size > max) cache.delete(cache.keys().next().value);
  };
  const falhou = () => {
    falhasSeguidas++;
    if (falhasSeguidas >= falhasMax) {
      falhasSeguidas = 0;
      pausaAte = agora() + pausaMs;
      console.warn('[ML] etiqueta por nicho: ' + falhasMax + ' falhas seguidas no createLink — pausada por '
        + Math.round(pausaMs / 60000) + ' min (segue o link original)');
    }
  };
  return async function resolver(linkCurto, nicho) {
    const original = linkCurto;
    try {
      if (!linkCurto || !ativo()) return original;
      const slug = String(nicho || '').toLowerCase();
      const etiqueta = Object.prototype.hasOwnProperty.call(ETIQUETAS_ML_NICHO, slug) ? ETIQUETAS_ML_NICHO[slug] : null;
      if (!etiqueta) return original;
      let host;
      try { host = new URL(String(linkCurto)).hostname; } catch { return original; }
      if (!RE_HOST_ML_NICHO.test(host)) return original;
      const info = origemDe(String(linkCurto));
      if (!info || !info.origem) return original;
      const k = String(linkCurto) + '|' + slug;
      const c = cache.get(k);
      if (c?.link) return c.link;
      if (c?.falhaAte && c.falhaAte > agora()) return original;
      let p = emVoo.get(k);
      if (!p) {
        if (pausaAte > agora()) return original;   // disjuntor aberto
        p = (async () => {
          try {
            const v = await gerar(info.origem, etiqueta);
            if (v && typeof v === 'string' && /^https?:\/\//i.test(v)) {
              falhasSeguidas = 0;
              guardar(k, { link: v });
              return v;
            }
            guardar(k, { falhaAte: agora() + negativoMs });
            falhou();
            return null;
          } catch (e) {
            guardar(k, { falhaAte: agora() + negativoMs });
            console.warn('[ML] variante do nicho ' + slug + ' falhou (segue o link original):', e.message);
            falhou();
            return null;
          } finally { emVoo.delete(k); }
        })();
        emVoo.set(k, p);
      }
      let timer;
      const limite = new Promise(r => { timer = setTimeout(() => r(null), limiteMs); });
      const v = await Promise.race([p, limite]).finally(() => clearTimeout(timer));
      return v || original;
    } catch (e) {
      console.warn('[ML] variante do nicho falhou (segue o link original):', e.message);
      return original;
    }
  };
}

/** linkCurto da oferta -> variante com a etiqueta do nicho; falha = linkCurto. */
export const linkMlDoNicho = criarResolvedorNichoMl({
  gerar: async (origem, etiqueta) => {
    const saida = await chamarCreateLink([origem], etiqueta);
    const u = saida[0];
    if (u?.created && u.short_url) return u.short_url;
    // 109 (etiqueta inexistente), 111 (fora do programa) etc.: sem variante.
    throw new Error(u ? (u.message || ('error_code ' + u.error_code)) : 'sem resposta do painel');
  },
  origemDe: (l) => _origemDoLinkMl.get(l) || null,
  ativo: tagNichoMlAtivo,
});

/**
 * @param {string[]} urls
 * @param {object}  [opcoes]
 * @param {object}  [opcoes.titulos]  mapa url -> titulo do produto. E o que
 *   permite classificar e escolher a etiqueta do nicho. Sem titulo o produto
 *   cai na etiqueta do balde geral (ou na tag da conta, se nao houver mapa) —
 *   nunca fica sem afiliado.
 */
export async function gerarLinksAfiliadoMl(urls, opcoes = {}) {
  const tagConta = tagMl();
  if (!tagConta) throw new Error('ML_TAG nao configurado');

  const titulos = opcoes.titulos || {};

  // Uma chamada por tag: o createLink aceita varias URLs, mas uma unica tag por
  // requisicao. Sem mapa de etiquetas todo mundo cai no mesmo balde e o numero
  // de chamadas continua sendo um, como antes.
  const porTag = new Map();
  for (const u of urls) {
    const titulo = titulos[u] || titulos[idDeUrl(u)] || '';
    // Categoria so vale quando o classificador tem confianca: etiqueta errada
    // e pior que etiqueta generica, porque contamina a medicao do nicho.
    const cls = titulo
      ? classificarProduto({ titulo, asin: idDeUrl(u), loja: 'Mercado Livre' })
      : null;
    const cat = (cls && categoriaConfiavel(cls)) ? cls.categoria : '';
    const t = tagMlDoProduto(idDeUrl(u), cat) || tagConta;
    if (!porTag.has(t)) porTag.set(t, []);
    porTag.get(t).push(u);
  }

  const respostas = [];
  for (const [t, lote] of porTag) {
    let saida;
    try { saida = await chamarCreateLink(lote, t); }
    catch (e) {
      if (t === tagConta) throw e;
      console.warn('[ML] createLink falhou com a tag ' + t + ' — repetindo com a tag da conta:', e.message);
      saida = await chamarCreateLink(lote, tagConta);
    }
    // error_code 109 = a tag nao existe na conta de afiliado. Acontece quando
    // alguem poe no pool uma tag que nao foi criada no painel do ML. O link
    // NAO pode sair sem afiliado valido, entao refaz com a tag da conta e
    // avisa — perde-se a segmentacao daquele item, nunca a comissao.
    const semTag = saida.filter((u) => !u.created && Number(u.error_code) === 109);
    if (semTag.length && t !== tagConta) {
      console.warn(`[ML] tag "${t}" nao esta associada a conta — ${semTag.length} link(s) refeitos com a tag da conta`);
      const refeitos = await chamarCreateLink(semTag.map((u) => u.entity || u.origin_url), tagConta);
      const chavesRefeitas = new Set(semTag.map((u) => u.entity || u.origin_url));
      respostas.push(...saida.filter((u) => !chavesRefeitas.has(u.origin_url || u.entity)), ...refeitos);
      continue;
    }
    respostas.push(...saida);
  }

  const mapa = new Map();
  for (const u of respostas) {
    const valor = u.created
      ? { link: u.short_url, linkLongo: u.long_url, codigoBusca: u.regex }
      : { erro: u.message || ('error_code ' + u.error_code) };
    const chave = u.origin_url || u.entity;
    mapa.set(chave, valor);
    // Indexa tambem pelo MLB: o painel pode devolver a origin_url normalizada
    // (barra final, maiusculas, parametro a mais) e o casamento por string
    // exata falharia em silencio, virando 'sem resposta do painel'.
    const id = idDeUrl(chave);
    if (id && !mapa.has(id)) mapa.set(id, valor);
    // Origem do link curto, para a variante por nicho do grupo (linkMlDoNicho).
    // Prefere a URL que NOS enviamos (pode ter pdp_filters=item_id:); o painel
    // pode devolver a origin_url normalizada.
    if (u.created && u.short_url) {
      try {
        const idP = idProdutoMl(chave);
        const enviada = urls.includes(chave) ? chave
          : (idP ? urls.find((x) => idProdutoMl(x) === idP) : null);
        registrarOrigemMl(u.short_url, enviada || chave);
      } catch (e) { /* registro e acessorio: nunca derruba a geracao */ }
    }
  }
  return mapa;
}

// ── PRODUTOS ──────────────────────────────────────────────────────────────

// ── TOKEN DO PAINEL DE AFILIADOS ──────────────────────────────────────────
// A API publica so devolve itens do proprio vendedor (403 para terceiros), entao
// os dados de produto vem da API interna do painel de afiliados — a mesma que a
// extensao do Busqy usa. O token vive em ML_AFF_TOKEN.
//
// Nao sabemos de antemao se esse token expira: o operador relata meses sem
// precisar trocar. Por isso o monitor abaixo nao assume validade — ele testa
// periodicamente e avisa no ato se parar de funcionar.

let _saudeAff = { ok: null, verificadoEm: null, erro: null, avisado: false };

export function tokenAffOk() { return !!credencialTsp('ML_AFF_TOKEN'); }
export function saudeAff() { return { ..._saudeAff, configurado: tokenAffOk() }; }

/**
 * O token e o cookie de sessao do ML em base64 (comeca com c3NpZD…, que decodifica
 * para "ssid="). Vai no header Cookie, nao em Authorization — foi por isso que a
 * primeira tentativa deu 404/403.
 */
export function cookieAff() {
  const bruto = (credencialTsp('ML_AFF_TOKEN') || '').trim();
  if (!bruto) return null;
  try {
    const decodificado = Buffer.from(bruto, 'base64').toString('utf-8');
    // So aceita se decodificar em algo com cara de cookie; senao usa como veio.
    if (/^[\w-]+=/.test(decodificado)) return decodificado;
  } catch (e) {}
  return bruto;
}

/** Nomes dos cookies presentes, sem revelar valores. */
export function chavesCookieAff() {
  const c = cookieAff();
  if (!c) return [];
  return c.split(/;\s*/).map(p => p.split('=')[0]).filter(Boolean);
}

/** Chamada crua a um endpoint do painel de afiliados, com o cookie de sessao. */
export async function chamarAff(url, opcoes = {}) {
  const cookie = cookieAff();
  if (!cookie) throw new Error('ML_AFF_TOKEN nao configurado');
  const res = await fetch(url, {
    ...opcoes,
    headers: {
      'Cookie': cookie,
      'Accept': 'application/json, text/plain, */*',
      'Content-Type': 'application/json',
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36',
      'Accept-Language': 'pt-BR,pt;q=0.9',
      ...(opcoes.headers || {}),
    },
    signal: AbortSignal.timeout(20000),
  });
  const texto = await res.text();
  let corpo; try { corpo = JSON.parse(texto); } catch (e) { corpo = texto.slice(0, 400); }
  return { status: res.status, corpo, ok: res.ok, url: res.url, redirecionado: res.redirected };
}

/**
 * Verifica se o token ainda responde. Chamado no boot e periodicamente.
 *
 * Separa falha DEFINITIVA de falha TRANSITORIA para nao gerar alarme falso:
 *  - definitiva (401/403 ou redirecionou para login): sessao caiu → avisa na hora
 *  - transitoria (5xx, 429, timeout, rede): instabilidade do ML → repete ate
 *    AFF_TENTATIVAS vezes, espacado, e so avisa se todas falharem
 * Em 18/09 um HTTP 500 isolado disparou o aviso com o token perfeitamente valido.
 *
 * @param {function} aoFalhar  callback para avisar o operador na primeira falha
 */
const AFF_TENTATIVAS = 3;
const AFF_ESPERAS_MS = [60 * 1000, 3 * 60 * 1000]; // entre tentativas
let _verificandoAff = false;

function classificarRespostaAff(r) {
  const foiParaLogin = /\/(jms\/[^/]+\/lgz|login)/i.test(r.url || '');
  if (r.status === 401 || r.status === 403 || foiParaLogin) {
    return { valido: false, definitivo: true,
             motivo: foiParaLogin ? 'sessao expirada (redirecionou para login)' : ('HTTP ' + r.status) };
  }
  if (r.ok) return { valido: true };
  // 5xx, 429 e afins: problema do lado do ML, nao do cookie.
  return { valido: false, definitivo: false, motivo: 'HTTP ' + r.status };
}

async function tentarAff(urlTeste) {
  try { return classificarRespostaAff(await chamarAff(urlTeste)); }
  catch (e) { return { valido: false, definitivo: false, motivo: e.message }; }
}

export async function verificarTokenAff(urlTeste, aoFalhar) {
  if (!tokenAffOk()) {
    _saudeAff = { ok: false, verificadoEm: new Date().toISOString(),
                  erro: 'ML_AFF_TOKEN nao configurado', avisado: _saudeAff.avisado };
    return _saudeAff;
  }
  // Uma verificacao por vez: com as esperas, a rotina horaria e o
  // /ml/aff/status?verificar=1 poderiam se sobrepor e duplicar requisicoes.
  if (_verificandoAff) return _saudeAff;
  _verificandoAff = true;
  try {
    let res = await tentarAff(urlTeste);
    const motivos = [];
    for (let i = 1; !res.valido && !res.definitivo && i < AFF_TENTATIVAS; i++) {
      motivos.push(res.motivo);
      console.warn(`[ML-AFF] Falha transitoria (${res.motivo}) — tentativa ${i + 1}/${AFF_TENTATIVAS} em ${AFF_ESPERAS_MS[i - 1] / 1000}s`);
      await new Promise(r => setTimeout(r, AFF_ESPERAS_MS[i - 1]));
      res = await tentarAff(urlTeste);
    }

    const antes = _saudeAff.ok;
    const erro = res.valido ? null
      : (res.definitivo ? res.motivo
         : `instabilidade persistente do ML (${[...motivos, res.motivo].join(', ')} em ${AFF_TENTATIVAS} tentativas)`);
    _saudeAff = {
      ok: res.valido,
      verificadoEm: new Date().toISOString(),
      erro,
      // Avisa uma vez por queda; se voltar a funcionar, rearma o aviso.
      avisado: res.valido ? false : _saudeAff.avisado,
    };
    if (!res.valido && !_saudeAff.avisado && typeof aoFalhar === 'function') {
      _saudeAff.avisado = true;
      await aoFalhar(erro);
    }
    if (res.valido && antes === false) console.log('[ML-AFF] Token voltou a funcionar.');
    return _saudeAff;
  } finally {
    _verificandoAff = false;
  }
}

/**
 * Se o token for um JWT, le o payload sem validar assinatura. Responde duas
 * perguntas sem expor o segredo: para qual API ele serve (iss/aud) e se tem
 * prazo de validade (exp).
 */
export function inspecionarTokenAff() {
  const tk = (credencialTsp('ML_AFF_TOKEN') || '').replace(/^Bearer\s+/i, '').trim();
  if (!tk) return { configurado: false };
  const base = { configurado: true, tamanho: tk.length, prefixo: tk.slice(0, 6) + '…', formatoJwt: false };
  const partes = tk.split('.');
  if (partes.length !== 3) {
    return { ...base, observacao: 'cookie de sessao (nao e JWT)',
             cookiesPresentes: chavesCookieAff() };
  }
  try {
    const payload = JSON.parse(Buffer.from(partes[1].replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf-8'));
    const exp = payload.exp ? new Date(payload.exp * 1000) : null;
    return {
      ...base, formatoJwt: true,
      emissor: payload.iss || null,
      audiencia: payload.aud || null,
      escopos: payload.scope || payload.scopes || null,
      emitidoEm: payload.iat ? new Date(payload.iat * 1000).toISOString() : null,
      expiraEm: exp ? exp.toISOString() : null,
      jaExpirou: exp ? exp.getTime() < Date.now() : null,
      duracaoHoras: (payload.exp && payload.iat) ? Math.round((payload.exp - payload.iat) / 360) / 10 : null,
      campos: Object.keys(payload).sort(),
    };
  } catch (e) { return { ...base, erro: 'falha ao decodificar payload: ' + e.message }; }
}

/** Sonda: chama qualquer caminho da API com o token atual. Diagnostico. */
export async function sondarMl(caminho) {
  const token = await tokenValido();
  const res = await fetch(API + caminho, {
    headers: { 'Authorization': 'Bearer ' + token, 'Accept': 'application/json' },
    signal: AbortSignal.timeout(20000),
  });
  const texto = await res.text();
  let corpo; try { corpo = JSON.parse(texto); } catch (e) { corpo = texto.slice(0, 300); }
  return { status: res.status, corpo };
}

export async function buscarProdutoMl(id) {
  return apiMl('/items/' + encodeURIComponent(id));
}

export function normalizarMl(it) {
  const preco = Number(it.price);
  const original = Number(it.original_price) || null;
  const desconto = (original && original > preco) ? Math.round((1 - preco / original) * 100) : 0;
  const img = (it.pictures?.[0]?.secure_url) || it.thumbnail || null;

  return {
    asin: it.id, id: it.id,
    titulo: it.title || '',
    marca: (it.attributes || []).find(a => a.id === 'BRAND')?.value_name || '',
    imagemUrl: img,
    link: comTagAfiliado(it.permalink),
    linkOriginal: it.permalink,
    preco: isFinite(preco) ? preco : null,
    precoTexto: isFinite(preco) ? 'R$ ' + preco.toFixed(2).replace('.', ',') : null,
    precoDe: original,
    precoDeFonte: original ? FONTE_API : null,
    precoDeTexto: original ? 'R$ ' + original.toFixed(2).replace('.', ',') : null,
    desconto,
    disponivel: it.status === 'active' && (it.available_quantity ?? 0) > 0,
    vendedor: it.seller_id ? String(it.seller_id) : null,
    vendas: it.sold_quantity ?? null,
    nota: null, avaliacoes: null,
    dealTermina: null, ehDeal: false,
    loja: 'Mercado Livre',
  };
}

// ── PIPELINE ──────────────────────────────────────────────────────────────

import { melhorCupom, melhorCupomAplicavel, codigosDaBaseCitados, cupomPorCodigo, cupomVigente,
         calcularDesconto, templateDaLoja, renderTemplate, varsDoProduto,
         casarCupomDaPagina, registrarCupomBase, comRastreio, codigosCitadosNoPost } from './radar-amazon.js';

// Rastreio identico ao da Amazon: registra o produto no ledger; para esta
// loja a URL sai intacta (parametro extra pode quebrar a atribuicao da rede).
// `rastrear: false` protege previews/simulacoes de sujar o ledger.
export function formatarOfertaMl(p, opcoes = {}) {
  const tpl = opcoes.template || templateDaLoja('Mercado Livre');
  const vars = varsDoProduto(opcoes.rastrear === false ? p : comRastreio(p), opcoes.cupom || null);
  vars.vendas = p.vendas || '';
  vars.codigo_busca = p.codigoBusca || '';
  return renderTemplate(tpl?.corpo || '', vars);
}

// ── CARD DO PERFIL SOCIAL (polycard) ──────────────────────────────────────
// O HTML do perfil embute o card do produto ja renderizado pelo proprio ML:
//   metadata: { id: MLB do anuncio, product_id: MLB de catalogo,
//               user_product_id: MLBU, url: permalink }
//   components: [{ type:'price', price:{ previous_price:{value}, current_price:{value} } },
//                { type:'shipping', shipping:{ text:'Frete gratis' } }, ...]
//
// Isto vale ouro para o anuncio classico: /items/{id} responde 403 e
// /products/{id}/items da 404, entao sem o card o item ficava sem preco e virava
// "pulado". Aqui o numero vem do proprio ML — nao do texto do post de terceiro,
// que pode estar velho ou errado.
//
// A pagina traz VARIAS listas de polycards (o destaque e os blocos de
// recomendacao). Pegar o card errado manda preco de outro produto para o grupo,
// entao o casamento e sempre pelo id do item que o CTA "Ir para produto" aponta;
// sem esse casamento, nao ha preco.

/** Recorta o JSON balanceado que comeca em `inicio` ({ ou [), respeitando strings. */
function recortarJson(texto, inicio) {
  const abre = texto[inicio];
  const fecha = abre === '[' ? ']' : '}';
  let nivel = 0, emString = false, escapado = false;
  for (let i = inicio; i < texto.length; i++) {
    const ch = texto[i];
    if (escapado) { escapado = false; continue; }
    if (ch === '\\') { escapado = true; continue; }
    if (ch === '"') { emString = !emString; continue; }
    if (emString) continue;
    if (ch === abre) nivel++;
    else if (ch === fecha) { nivel--; if (!nivel) return texto.slice(inicio, i + 1); }
  }
  return null;
}

/** Primeiro no da arvore que satisfaz `fn`. Os componentes mudam de lugar entre
 *  versoes do card; procurar por forma custa menos que perseguir o caminho. */
function acharNo(no, fn, profundidade = 0) {
  if (!no || typeof no !== 'object' || profundidade > 8) return null;
  if (fn(no)) return no;
  for (const v of Array.isArray(no) ? no : Object.values(no)) {
    const achado = acharNo(v, fn, profundidade + 1);
    if (achado) return achado;
  }
  return null;
}

const numeroOuNulo = (v) => (Number(v) > 0 ? Number(v) : null);

// Rotulo da origem do preco "de", para o relatorio saber de onde veio o numero.
const FONTE_SOCIAL = 'card-perfil-social';

// ── AMOSTRAS DO CARD DO PERFIL SOCIAL (medicao) ───────────────────────────
// O card e o mesmo componente que a busca do ML renderiza, ja filtrado pela
// conta logada — e o candidato natural a substituir o bloco de cupom que a
// pagina do anuncio publicava antes do bloqueio. So que o parser atual le
// preco e frete e descarta o resto, entao nao da para saber se o selo de cupom
// vem junto. Aqui os ultimos cards ficam inteiros na memoria (nenhuma
// requisicao nova: sao os mesmos ~270 perfis que o radar ja abre por dia) para
// que o formato real seja lido em /ml/diagnostico-card-social.
// Fase de medicao: nada disso alimenta preco nem cupom.
const MAX_AMOSTRAS_CARD = 12;
const _amostrasCard = [];

function guardarAmostraCard(card) {
  try {
    const bruto = JSON.stringify(card);
    // Card gigante e sinal de grade inteira, nao de item: nao serve de amostra.
    if (!bruto || bruto.length > 60000) return;
    const tipos = [...new Set([...bruto.matchAll(/"type"\s*:\s*"([^"]{1,40})"/g)].map(m => m[1]))];
    _amostrasCard.unshift({
      em: new Date().toISOString(),
      itemId: card?.metadata?.id || null,
      catalogoId: card?.metadata?.product_id || card?.metadata?.user_product_id || null,
      tipos,
      // O que interessa de fato: o card fala de cupom em algum lugar?
      mencionaCupom: /cupom|coupon|discount_code|voucher/i.test(bruto),
      trechosCupom: [...bruto.matchAll(/.{0,120}(?:cupom|coupon)[\s\S]{0,160}/gi)]
        .slice(0, 4).map(m => m[0]),
      card,
    });
    if (_amostrasCard.length > MAX_AMOSTRAS_CARD) _amostrasCard.length = MAX_AMOSTRAS_CARD;
  } catch (e) { /* amostra e diagnostico: nunca derruba a leitura */ }
}

/** Ultimos cards de perfil social lidos, inteiros, para diagnostico. */
export function amostrasCardSocialMl() {
  return { total: _amostrasCard.length, maximo: MAX_AMOSTRAS_CARD,
           comCupom: _amostrasCard.filter(a => a.mencionaCupom).length,
           amostras: _amostrasCard };
}

/**
 * Preco e ids do card cujo produto bate com QUALQUER um dos ids informados.
 *
 * O casamento e cruzado de proposito: no anuncio classico o id que a URL entrega
 * (MLB-3652376861) aparece no card como `metadata.id`, enquanto no catalogo o
 * mesmo lugar da URL entrega o `product_id`. Comparar cada id so com o campo
 * "equivalente" fazia o anuncio classico — justamente o caso que este card veio
 * resolver — nao casar com nada e voltar sem preco.
 *
 * Devolve null quando nao ha card correspondente: preco de outro produto no
 * grupo e pior que produto sem preco.
 */
function dadosDoPolycard(html, ...ids) {
  const alvos = new Set(ids.filter(Boolean).map(x => String(x).toUpperCase()));
  if (!alvos.size) return null;
  const re = /"polycards"\s*:\s*\[/g;
  let m;
  while ((m = re.exec(html))) {
    const bruto = recortarJson(html, m.index + m[0].length - 1);
    if (!bruto) continue;
    let cards;
    try { cards = JSON.parse(bruto); } catch (e) { continue; }
    if (!Array.isArray(cards)) continue;
    const card = cards.find((k) => {
      const md = k?.metadata || {};
      return [md.id, md.product_id, md.user_product_id]
        .some(v => v && alvos.has(String(v).toUpperCase()));
    });
    if (!card) continue;

    guardarAmostraCard(card);
    const noPreco = acharNo(card, (n) => n?.type === 'price' && n?.price?.current_price);
    const noFrete = acharNo(card, (n) => n?.type === 'shipping' && n?.shipping?.text);
    const preco = numeroOuNulo(noPreco?.price?.current_price?.value);
    if (!preco) return null;   // card sem preco nao serve de fonte
    const de = numeroOuNulo(noPreco?.price?.previous_price?.value);
    return {
      preco,
      precoDe: de && de > preco ? de : null,
      freteGratis: /gr[aá]tis/i.test(noFrete?.shipping?.text || ''),
      itemId: String(card.metadata?.id || '').toUpperCase() || null,
      catalogoId: String(card.metadata?.product_id || card.metadata?.user_product_id || '').toUpperCase() || null,
      fonte: 'perfil-social',
    };
  }
  return null;
}

/** MLB do anuncio escondido na URL do CTA (pdp_filters=item_id%3AMLB..., wid=MLB...). */
function itemIdDaUrlCta(u) {
  const m = String(u || '').match(/(?:item_id(?:%3A|:)|wid=)(MLB\d{6,})/i);
  return m ? m[1].toUpperCase() : null;
}

/**
 * Links de afiliado de terceiros (meli.la -> /social/{tag}) nao apontam para o
 * produto: abrem o perfil social do divulgador, com o item compartilhado no topo
 * e uma lista de recomendados embaixo. O produto certo esta no botao "Ir para
 * produto" — link literal, sem criptografia.
 *
 * Nao usamos o primeiro MLB do HTML: os primeiros que aparecem sao dos blocos de
 * recomendacao, e pegar qualquer um mandaria o cliente para o produto errado.
 */
export async function produtoDePerfilSocial(urlSocial) {
  // Leitura LOGADA (vai com o cookie de afiliado), no mesmo balde de /cupons e
  // do linkbuilder — nao no do PDP anonimo. Fora do ar so por ML_SOCIAL=0 ou
  // pela pausa automatica do circuit breaker.
  if (!ML_SOCIAL)
    throw new Error('leitura de perfil de afiliado desativada (ML_SOCIAL=0)');
  if (Date.now() < _social.pausadoAte)
    throw new Error('leitor de perfil de afiliado pausado ate '
      + new Date(_social.pausadoAte).toISOString() + ' (antibot em pagina logada)');
  const cookie = cookieAff();
  if (!cookie) throw new Error('ML_AFF_TOKEN nao configurado');
  await espacarSocial();
  const res = await fetch(urlSocial, {
    headers: {
      'Cookie': cookie,
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36',
      'Accept': 'text/html,application/xhtml+xml,*/*;q=0.8',
      'Accept-Language': 'pt-BR,pt;q=0.9',
    },
    redirect: 'follow',
    signal: AbortSignal.timeout(25000),
  });
  // 403/429 no perfil e a mesma coisa que a tela antibot: conta para a pausa.
  if (!res.ok) {
    if (res.status === 403 || res.status === 429) registrarSocialBloqueado(urlSocial);
    throw new Error('perfil social respondeu HTTP ' + res.status);
  }
  const html = await res.text();

  // Tela antibot servida com 200: sem isso o leitor insistiria a cada produto.
  if (htmlLogadoBloqueado(html)) {
    registrarSocialBloqueado(urlSocial);
    throw new Error('perfil social caiu na tela antibot');
  }
  registrarSocialOk();
  registrarLogadaOkMl();

  // Ancora principal: o titulo declarado pelo proprio ML para a pagina.
  const tituloAlvo = (html.match(/<meta[^>]+property=["']og:title["'][^>]*content=["']([^"']+)/i) || [])[1] || null;

  // Ancora mais confiavel: o bloco JSON do CTA "Ir para produto", que traz a
  // URL canonica do item em destaque. Os href do HTML sao o plano B — a pagina
  // lista recomendacoes, e escolher entre elas depende do desempate por titulo.
  const cta = html.match(/"id"\s*:\s*"show_product"[\s\S]{0,400}?"url"\s*:\s*"([^"]+)"/i);
  if (cta) {
    const u = cta[1].replace(/\\u002F/gi, '/').replace(/\\\//g, '/');
    const abs = /^https?:\/\//i.test(u) ? u : 'https://' + u.replace(/^\/+/, '');
    // O card do destaque tem preco, frete e o id de catalogo do mesmo item que
    // este botao aponta. Sem casamento de id nao ha preco — melhor voltar so com
    // a URL e deixar o resto do pipeline decidir do que arriscar numero errado.
    const card = dadosDoPolycard(html, itemIdDaUrlCta(cta[1]), idProdutoMl(abs), idDeUrl(abs));
    // og:image do perfil e a foto do item em DESTAQUE — a mesma que o CTA aponta.
    registrarOrigemSocial('destaque', urlSocial);
    return { url: abs, titulo: tituloAlvo, imagem: metaConteudo(html, 'og:image') || null,
             origemProduto: 'destaque', ...(card || {}) };
  }

  // O link do botao "Ir para produto". Aceita item, catalogo (/p/) e catalogo
  // unificado (/up/MLBU) — este ultimo faltava e derrubava o link inteiro.
  const candidatos = [...html.matchAll(/href=["']([^"']*\/(?:MLB-\d{6,}[^"'?]*|p\/MLB\d{6,}|up\/MLBU\d{6,})[^"']*)["']/gi)]
    .map(m => m[1]);
  if (!candidatos.length) return null;

  // Prefere o candidato cujo slug bate com o og:title — evita pegar um item dos
  // blocos "Quem viu este produto tambem comprou".
  let escolhido = candidatos[0];
  if (tituloAlvo) {
    const chave = tituloAlvo.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
    const pedacos = chave.split('-').filter(t => t.length > 3);
    let melhorNota = -1;
    for (const c of candidatos) {
      const alvo = c.toLowerCase();
      const nota = pedacos.reduce((n, t) => n + (alvo.includes(t) ? 1 : 0), 0);
      if (nota > melhorNota) { melhorNota = nota; escolhido = c; }
    }
    // Nenhum candidato parecido com o titulo: melhor nao arriscar.
    if (melhorNota <= 0) return null;
  }

  const url = escolhido.startsWith('http') ? escolhido : 'https://www.mercadolivre.com.br' + escolhido;
  const limpa = url.split('?')[0];
  const card = dadosDoPolycard(html, itemIdDaUrlCta(url), idProdutoMl(limpa), idDeUrl(limpa));
  // Sem CTA: o produto saiu do casamento com o og:title, que numa pagina de
  // vitrine e o primeiro card da grade e nao "o produto do link". Nao e
  // descartado nesta fase — so marcado, para o volume aparecer no contador.
  registrarOrigemSocial('vitrine', urlSocial);
  console.warn('[ML] Perfil social SEM CTA de produto — item veio da grade (procedencia: vitrine): '
    + String(urlSocial).slice(0, 120));
  return { url: limpa, titulo: tituloAlvo, origemProduto: 'vitrine', ...(card || {}) };
}

/**
 * URL que vai ao painel de afiliados: sem fragmento e sem query.
 * Link copiado do navegador vem com tracking colado (#position=1&search_layout,
 * ?pdp_filters=...). Nada disso identifica o produto, e o painel responde com a
 * origin_url ja limpa — a chave do mapa deixava de bater e o link "sumia".
 * No radar isso nao aparecia porque os links dos grupos chegam encurtados e o
 * redirect ja entrega a URL canonica.
 */
function urlCanonicaMl(u) {
  // Link de anuncio patrocinado (click1.mercadolivre.com.br/mclics/clicks/...)
  // leva o MLB so na query. Cortar a query deixava ".../MLB/count" como URL do
  // produto: o cadastro gravava isso e o createLink respondia "URL not allowed
  // in affiliates program" para produto que tem comissao (16/09, MLB46108035).
  if (RE_RASTREADOR_ML.test(String(u || ''))) {
    const destino = urlProdutoDeRastreadorMl(u);
    if (destino) return destino;
  }
  try { const x = new URL(u); return x.origin + x.pathname; }
  catch (e) { return String(u).split('#')[0].split('?')[0]; }
}

/** Contador de clique de anuncio patrocinado: nao e pagina de produto. */
const RE_RASTREADOR_ML = /^https?:\/\/click\d*\.mercadoli[vb]re\.com(\.br)?\/|\/mclics\//i;

/**
 * URL do produto a partir do link de rastreio. Primeiro procura um destino
 * completo embutido na query; sem ele, monta pelo MLB. Id de catalogo tem ate
 * 8 digitos (/p/MLB46108035); anuncio classico tem 9 ou mais (/MLB-5205063617).
 */
function urlProdutoDeRastreadorMl(u) {
  let texto = String(u || '');
  for (let i = 0; i < 3; i++) {
    try { const d = decodeURIComponent(texto); if (d === texto) break; texto = d; }
    catch (e) { break; }
  }
  const embutida = texto.slice(1).match(/https?:\/\/(?:www\.|produto\.)?mercadolivre\.com\.br\/[^\s&"'<>]+/i);
  if (embutida && idProdutoMl(embutida[0]) && !RE_RASTREADOR_ML.test(embutida[0])) {
    try { const x = new URL(embutida[0]); return x.origin + x.pathname; } catch (e) { /* segue pelo id */ }
  }
  const id = idProdutoMl(texto);
  if (!id) return null;
  if (/^MLBU/i.test(id)) return 'https://www.mercadolivre.com.br/up/' + id;
  const digitos = id.replace(/^MLB/i, '');
  return digitos.length <= 8
    ? 'https://www.mercadolivre.com.br/p/MLB' + digitos
    : 'https://produto.mercadolivre.com.br/MLB-' + digitos;
}

/**
 * @param {string} texto
 * @param {object} opcoes
 *   leitura=true  para ANTES do createLink e devolve so { produto }, sem link
 *                 de afiliado, sem mensagem e sem cupom.
 *
 * O modo leitura existe para o radar poder alimentar a serie de precos 24h,
 * inclusive fora da janela de disparo do grupo. Parar antes do createLink NAO
 * e economia de requisicao: e obrigatorio. gerarLinksAfiliadoMl GRUDA a
 * etiqueta de nicho no produto na primeira geracao, e ela nao gira depois —
 * o relatorio do ML nao separa resultado por data de disparo. Gerar link numa
 * leitura noturna queimaria a etiqueta de um produto que nao vai ser divulgado,
 * e quando ele voltasse na janela a segmentacao ja estaria perdida.
 */
export async function processarTextoMl(texto, opcoes = {}) {
  // URLs completas, nao so o MLB: o createLink recebe a URL de origem.
  const urls = [...new Set(String(texto || '').match(REGEX_URL_ML) || [])]
    .map(u => u.replace(/[)\]}.,;!]+$/, ''));
  if (!urls.length) return [];

  // Encurtador precisa virar URL canonica antes de ir para o painel.
  const canonicas = [];
  const dicasMlb = new Map();   // url canonica -> MLB do anuncio, quando a URL trazia
  const cardsSocial = new Map();// url canonica -> preco/frete lidos do card do perfil
  const origemSocial = new Map();// url canonica -> 'destaque' | 'vitrine'
  // url canonica -> link como ele aparece NO POST. O casamento de cupom por
  // bloco precisa saber onde, no texto, este link estava escrito.
  const urlNoPost = new Map();
  for (const u of urls) {
    let alvo = u;
    let card = null;
    let origem = null;
    if (!idProdutoMl(alvo)) {
      try {
        // Com card: o perfil social e lido UMA vez e entrega URL e preco juntos.
        const r = await resolverLinkMlComCard(alvo);
        alvo = r.url;
        card = r.card;   // null quando nao veio de perfil ou o card nao casou
        origem = r.origemProduto || null;
        if (r.titulo) console.log('[ML] Perfil social -> produto: ' + r.titulo
          + (card ? ' (card: R$ ' + card.preco + ')' : ' (card sem preco)')
          + (origem ? ' [' + origem + ']' : ''));
      }
      catch (e) { console.warn('[ML] Falha ao resolver', u, '-', e.message); continue; }
    }
    if (idProdutoMl(alvo)) {
      const canon = urlCanonicaMl(alvo);
      canonicas.push(canon);
      // wid/MLB do anuncio some na canonizacao; guardado para o fallback pela API.
      const mlb = idDeUrl(alvo) || idDeUrl(u);
      if (mlb && !dicasMlb.has(canon)) dicasMlb.set(canon, mlb);
      if (card && !cardsSocial.has(canon)) cardsSocial.set(canon, card);
      if (origem && !origemSocial.has(canon)) origemSocial.set(canon, origem);
      if (!urlNoPost.has(canon)) urlNoPost.set(canon, u);
    }
    else console.warn('[ML] Sem id de produto apos resolver:', u);
  }
  if (!canonicas.length) return [];

  // Dados do produto ANTES do createLink. A ordem importa: a etiqueta de nicho
  // e escolhida dentro de gerarLinksAfiliadoMl a partir do TITULO, e o link do
  // grupo-fonte chega cru, sem titulo nenhum. Gerando o link primeiro, todo
  // produto do radar caia na etiqueta 'geral' — cadeirinha de bebe e
  // esmerilhadeira inclusive — e a medicao por nicho no ML nunca saia do papel.
  // Nao ha requisicao extra: buscarDadosProdutoMl ja era chamada para cada URL,
  // so que depois. De brinde, a trilha lida aqui alimenta o cache do
  // classificador, entao a classificacao fica melhor do que so pelo titulo.
  const dadosPorUrl = new Map();
  const falhaDados = new Map();
  // Espacamento entre leituras. Cada produto custa ~4 requisicoes no dominio do
  // ML (hops do meli.la + perfil social + PDP); um lote grande sem pausa vira
  // rajada, que e exatamente o que o antibot mede. O historico e claro: as
  // horas de pico (23 a 30 ofertas/h, 21/08 e 27/08) foram seguidas de bloqueio
  // e de um dia inteiro perdido. A funcao de backfill logo abaixo ja pausava
  // 700ms por esse motivo — producao, que faz muito mais volume, nao pausava
  // nada. Com o bloqueio ativo a leitura nem toca a pagina, entao nao ha o que
  // espacar: a pausa so vale quando estamos de fato batendo na PDP.
  const pausaPdpMs = Number(process.env.ML_PAUSA_PDP_MS || 1500);
  let primeira = true;
  for (const url of canonicas) {
    if (!primeira && pausaPdpMs > 0 && !estadoAntibotMl().confirmadoAgora) {
      await new Promise(r => setTimeout(r, pausaPdpMs));
    }
    primeira = false;
    try { dadosPorUrl.set(url, await buscarDadosProdutoMl(url, {
            id: dicasMlb.get(url) || null, card: cardsSocial.get(url) || null })); }
    catch (e) {
      // Oferta suspeita no catalogo nao tenta o nosso link (mesmo catalogo,
      // mesmo anuncio): vira descarte com o laudo.
      if (e?.ofertaSuspeita) { falhaDados.set(url, e.message); continue; }
      // Link colado a mao no painel (/mkt/montar): nao passou por perfil de
      // terceiro, entao nao ha card — e anuncio classico nao tem catalogo na
      // API nem pagina para ler. Sobra passar pelo NOSSO proprio link, cujo
      // perfil social renderiza o card do item.
      //
      // Fica atras de opcao porque gera link de afiliado antes da hora: no radar
      // automatico isso queimaria a etiqueta de nicho de produtos que talvez nem
      // sejam divulgados. O titulo vem do slug da URL justamente para a etiqueta
      // sair certa mesmo sem ter lido o produto ainda.
      if (opcoes.viaNossoLink) {
        try {
          const viaNosso = await dadosPeloNossoLinkMl(url, nomeDoSlugMl(url));
          dadosPorUrl.set(url, viaNosso.dados);
          console.log('[ML] ' + (idProdutoMl(url) || url) + ' — preco pelo card do NOSSO perfil social: R$ '
            + viaNosso.dados.preco);
          continue;
        } catch (e2) { falhaDados.set(url, e.message + ' — e pelo nosso link: ' + e2.message); continue; }
      }
      falhaDados.set(url, e.message);
    }
  }

  // Leitura pela API de catalogo unificado (/up/MLBU) nao tem nome — a API nao
  // expoe titulo de anuncio de terceiro por nenhum caminho. O nome esta no
  // texto do post, mas so vale se ele PROVAR que fala deste produto: a linha
  // tem que cair na mesma categoria da trilha que a API devolveu. Sem prova,
  // fica sem titulo e o produto e descartado adiante — publicar "CORRE QUE
  // ACABA" como nome de produto seria pior que nao publicar.
  for (const [url, d] of dadosPorUrl) {
    if (d?.titulo || !d) continue;
    const achado = tituloDoTextoMl(texto, d.trilha);
    if (achado) {
      d.titulo = achado.titulo;
      d.tituloDoTexto = true;
      console.log('[ML] ' + (idProdutoMl(url) || url) + ' — titulo do post aceito ('
        + achado.sinal + '): "' + achado.titulo + '"');
    } else {
      // Link colado a mao (criar oferta): o operador revisa o nome antes de
      // publicar, entao o slug da URL — gerado pelo proprio ML a partir do
      // titulo — serve de ponto de partida em vez do campo vazio. No radar
      // continua sem titulo e descartado: la ninguem revisa.
      const doSlug = opcoes.viaNossoLink
        ? (nomeDoSlugMl(url) || nomeDoSlugMl(urlNoPost.get(url) || ''))
        : '';
      if (doSlug) {
        d.titulo = doSlug;
        d.tituloDoSlug = true;
        console.log('[ML] ' + (idProdutoMl(url) || url) + ' — sem nome na API; titulo do slug: "' + doSlug + '"');
      } else {
        console.warn('[ML] ' + (idProdutoMl(url) || url) + ' — sem titulo: a API nao devolve nome '
          + 'e nenhuma linha do post bateu com a categoria' + (d.trilha ? ' "' + d.trilha + '"' : ''));
      }
    }
  }

  const titulos = {};
  for (const [url, d] of dadosPorUrl) if (d?.titulo) titulos[url] = d.titulo;

  // ── MODO LEITURA: para aqui, antes de qualquer link de afiliado. ──
  if (opcoes.leitura) {
    const so = [];
    for (const url of canonicas) {
      const dados = dadosPorUrl.get(url);
      if (!dados || !Number.isFinite(dados.preco)) continue;
      so.push({ produto: {
        asin: idProdutoMl(url), id: idProdutoMl(url),
        titulo: dados.titulo ? decodificarEntidades(dados.titulo) : '', loja: 'Mercado Livre',
        preco: dados.preco, precoDe: dados.precoDe ?? null,
        disponivel: dados.disponivel, link: url, trilha: dados.trilha || null,
      }, leitura: true });
    }
    return so;
  }

  // So quem teve dados lidos vai ao createLink. A geracao GRUDA a etiqueta de
  // nicho no produto (ver gerarLinksAfiliadoMl), entao gerar link para um
  // candidato que vai ser descartado logo depois queima a etiqueta a troco de
  // nada — em 25/08, com o antibot barrando toda pagina, foi um createLink por
  // link capturado, o dia inteiro, sem uma oferta sequer sair.
  const descartes = [];
  for (const url of canonicas) {
    if (dadosPorUrl.has(url)) continue;
    descartes.push({ produto: { loja: 'Mercado Livre', asin: idProdutoMl(url), titulo: url, link: url },
                     descartadoPor: 'dados do produto: ' + (falhaDados.get(url) || 'nao lidos') });
  }
  const legiveis = canonicas.filter(u => dadosPorUrl.has(u));
  if (!legiveis.length) return descartes;

  // LINK FIXADO NA OFERTA (17/11/2026, mesma regra da vitrine de 24/10):
  // catalogo /p/ compartilhado sem vendedor abre no vendedor que o ML escolher
  // para quem clica — muitas vezes outro, com outro preco (ou so "Ver opcoes de
  // compra"). Quando sabemos a oferta de onde saiu o preco, o link de afiliado
  // e gerado para /p/{id}?pdp_filters=item_id:{item}. Se o painel recusar,
  // segunda rodada com o link do catalogo, como antes.
  const alvoDe = new Map();
  for (const url of legiveis) alvoDe.set(url, urlOfertaCatalogoMl(url, dadosPorUrl.get(url)) || url);
  const titulosAlvo = {};
  for (const url of legiveis) if (titulos[url]) titulosAlvo[alvoDe.get(url)] = titulos[url];
  const pegar = (mapa, alvo, url) => mapa.get(alvo) || mapa.get(url) || mapa.get(idDeUrl(alvo)) || mapa.get(idDeUrl(url));

  let links;
  try { links = await gerarLinksAfiliadoMl(legiveis.map(u => alvoDe.get(u)), { titulos: titulosAlvo }); }
  catch (e) {
    console.error('[ML] createLink falhou:', e.message);
    return [...descartes, ...legiveis.map(u => ({ produto: { loja: 'Mercado Livre', link: u },
                                                 descartadoPor: 'painel de afiliados: ' + e.message }))];
  }
  const resultado = new Map();
  const recusados = [];
  for (const url of legiveis) {
    const alvo = alvoDe.get(url);
    const r = pegar(links, alvo, url);
    if (alvo !== url && (!r || r.erro)) {
      console.warn('[ML] ' + idProdutoMl(url) + ' — painel recusou o link fixado na oferta ('
        + ((r && r.erro) || 'sem resposta') + '); usando o link do catalogo');
      recusados.push(url);
    } else resultado.set(url, r);
  }
  if (recusados.length) {
    try {
      const t2 = {};
      for (const u of recusados) if (titulos[u]) t2[u] = titulos[u];
      const l2 = await gerarLinksAfiliadoMl(recusados, { titulos: t2 });
      for (const u of recusados) resultado.set(u, l2.get(u) || l2.get(idDeUrl(u)));
    } catch (e) {
      for (const u of recusados) resultado.set(u, { erro: 'painel de afiliados: ' + e.message });
    }
  }

  const saida = [...descartes];
  for (const url of legiveis) {
    const r = resultado.get(url) || { erro: 'sem resposta do painel' };
    if (r.erro) {
      saida.push({ produto: { loja: 'Mercado Livre', titulo: url, link: url },
                   descartadoPor: r.erro });
      continue;
    }

    const dados = dadosPorUrl.get(url);

    const p = {
      // idProdutoMl, nao idDeUrl: idDeUrl so casa MLB+digitos e devolve null
      // para o catalogo unificado (MLBU). Com o fallback antigo (|| r.link) o
      // asin virava o meli.la curto — 23% das ofertas ML de agosto sairam
      // assim, furando o dedup por produto e sujando o ledger de atribuicoes
      // com refs do tipo 'httpsmelila1oand8j', que o coletor de comissoes nao
      // casa com nada. Sem id de produto e melhor null do que um id falso.
      asin: idProdutoMl(url), id: idProdutoMl(url),
      titulo: dados.titulo ? decodificarEntidades(dados.titulo) : '',
      marca: dados.marca || '',
      imagemUrl: dados.imagem || await imagemPeloNossoLinkMl(r.link),
      link: r.link,                 // meli.la curto, com atribuicao
      linkLongo: r.linkLongo,
      codigoBusca: r.codigoBusca,   // ex: DAVILE-QLJD
      preco: dados.preco,
      precoTexto: dados.preco ? 'R$ ' + dados.preco.toFixed(2).replace('.', ',') : null,
      precoDe: dados.precoDe,
      precoDeFonte: dados.precoDeFonte || null,
      precoDeTexto: dados.precoDe ? 'R$ ' + dados.precoDe.toFixed(2).replace('.', ',') : null,
      desconto: (dados.precoDe && dados.preco && dados.precoDe > dados.preco)
        ? Math.round((1 - dados.preco / dados.precoDe) * 100) : 0,
      disponivel: dados.disponivel,
      vendedor: dados.vendedor,
      nota: dados.nota, avaliacoes: dados.avaliacoes,
      dealTermina: null, ehDeal: false,
      trilha: dados.trilha || null,
      // De onde vieram preco e trilha: pagina, API oficial, card do perfil de
      // terceiro ou card do nosso proprio perfil. Aparece no painel de criar
      // oferta e no diagnostico — sem isso nao da para saber por que um item
      // saiu sem trilha ou com preco diferente do que a API mostra.
      fonteDados: dados.fonte || null,
      trilhaFonte: dados.trilhaFonte || null,
      // 'destaque' = veio do CTA do perfil (o link aponta para ESTE item).
      // 'vitrine'  = veio do casamento por og:title numa pagina sem CTA, isto e,
      // possivelmente um card qualquer de uma lista. null = link direto de PDP.
      origemProduto: origemSocial.get(url) || null,
      loja: 'Mercado Livre',
    };

    // Sem nome nao ha oferta: a mensagem sairia comecando pelo preco, o dedup
    // por titulo nao funciona e a etiqueta de nicho cai no balde geral.
    if (!p.titulo)     { saida.push({ produto: p, descartadoPor: 'sem título do produto (API não expõe nome e o post não identifica)' }); continue; }
    if (!p.preco)      { saida.push({ produto: p, descartadoPor: 'sem preço na página' }); continue; }
    if (!p.disponivel) { saida.push({ produto: p, descartadoPor: 'produto pausado ou sem estoque' }); continue; }

    // Duas fontes de cupom, nesta ordem:
    //   1. o proprio anuncio — o ML confirmou que o cupom se aplica a ESTE item
    //      e ja declarou quanto economiza. E a unica fonte que enxerga restricao
    //      de categoria e de vendedor.
    //   2. o texto do post — inferencia: o cupom foi citado, mas nada garante
    //      que o item e elegivel.
    // A pagina vence quando casa com a base, porque promete um desconto que o
    // checkout realmente entrega.
    // Post de UM produto que cita UM codigo fora da base, e o anuncio declara
    // UM cupom cujo desconto fecha com o preco do post: cadastra o codigo com a
    // regra da pagina ANTES de resolver, para esta oferta ja sair com ele.
    let cupomAprendido = null;
    if (legiveis.length === 1) {
      try { cupomAprendido = aprenderCupomCitadoMl(dados.cuponsPagina, p.preco, texto, { precoDoPost: opcoes.precoDoPost, id: p.id }); }
      catch (e) { console.warn('[CUPOM-PAGINA] ML aprendizado falhou: ' + e.message); }
    }
    const daPagina = resolverCupomPaginaMl(dados.cuponsPagina, p.preco);
    let cupom = daPagina.cupom;
    // urlOrigem: o link como ele aparece NO POST. Post que cita varios cupons
    // (um por categoria) so pode casar o codigo escrito no mesmo bloco deste
    // link — ver melhorCupom(). Com um cupom so citado, nada muda.
    if (!cupom) cupom = melhorCupom('Mercado Livre', p.preco, texto,
                                    { urlOrigem: urlNoPost.get(url) || null });

    // Varios cupons citados e nenhum casou com o bloco deste link: a oferta sai
    // pelo preco cheio enquanto o post promete desconto. Nao e erro, mas nao
    // pode auto-enviar — o server usa este campo para segurar na fila.
    const _multiCupom = codigosDaBaseCitados('Mercado Livre', texto);
    const _cupomAmbiguo = (!cupom && _multiCupom.length >= 2)
      ? { codigos: _multiCupom, link: urlNoPost.get(url) || url } : null;
    if (_cupomAmbiguo) {
      console.warn('[ML] ' + p.id + ' — post cita ' + _multiCupom.length
        + ' cupons (' + _multiCupom.join(', ') + ') e nenhum e do bloco deste link; vai sem cupom.');
    }

    if (cupom?.daPagina) {
      console.log('[ML] ' + p.id + ' + cupom do anúncio ' + cupom.codigo +
                  (cupom.ambiguo ? ' (ambíguo)' : '') + ' — R$ ' + cupom.desconto);
    } else if (cupom) {
      console.log('[ML] ' + p.id + ' + cupom ' + cupom.reg.codigo);
    }
    if (daPagina.aviso) {
      console.log('[ML] ' + p.id + ' — ' + daPagina.aviso.motivo + ' (' + daPagina.aviso.percentual + ')');
    }

    saida.push({
      produto: p,
      cupom: cupom
        ? (cupom.daPagina
            ? { codigo: cupom.codigo, desconto: cupom.desconto, citado: true,
                generico: false, daPagina: true, ambiguo: !!cupom.ambiguo,
                semCodigo: !!cupom.semCodigo, segmentado: !!cupom.segmentado,
                naoResgatado: !!cupom.naoResgatado,
                idCampanhaLoja: cupom.idCampanhaLoja, reg: cupom.reg }
            : { codigo: cupom.reg.codigo, desconto: cupom.desconto,
                citado: cupom.citado, generico: !!cupom.generico, daPagina: false })
        : null,
      // Cupom no anuncio sem correspondente na base: o server avisa o operador.
      avisoCupomPagina: daPagina.aviso,
      cupomAmbiguo: _cupomAmbiguo,
      ...(cupomAprendido ? { cupomAprendido } : {}),
      precoFinal: cupom ? Math.max(0, p.preco - cupom.desconto) : p.preco,
      mensagem: formatarOfertaMl(p, { cupom }),
    });
    await new Promise(r2 => setTimeout(r2, 400));
  }
  return saida;
}


// ── SINCRONIZACAO DE CUPONS ────────────────────────────────────────────────
// A pagina "Meus cupons" do ML lista os cupons ativos da conta com valor,
// minimo, teto e — quando esta perto de acabar — um contador de expiracao.
// E a unica fonte real de validade: melhor que o TTL de 24h, que e chute.

const URL_CUPONS_ML = 'https://www.mercadolivre.com.br/cupons/active';

// ── PAUSA DOS CUPONS DO ML (set/2026) ──────────────────────────────────────
// A conta passou a receber HTTP 403 no input-code, inclusive digitando o codigo
// a mao no site e no app, enquanto outras contas ativam o mesmo cupom. A
// hipotese e restricao antifraude pelo volume de acessos automatizados. Com a
// pausa ligada NENHUMA chamada toca /cupons: nem ativacao (input-code), nem
// leitura de "Meus cupons", nem o sync de campanhas. Padrao: PAUSADO.
// Para religar: variavel CUPONS_ML_PAUSADO=0 no Railway.
const CUPONS_ML_PAUSADO = String(process.env.CUPONS_ML_PAUSADO ?? '1') !== '0';
const ERRO_CUPONS_PAUSADO = 'acesso aos cupons do ML pausado (CUPONS_ML_PAUSADO)';
if (CUPONS_ML_PAUSADO) console.warn('[CUPONS-ML] ' + ERRO_CUPONS_PAUSADO + ' — nenhuma chamada a /cupons sera feita.');

/**
 * Converte dinheiro escrito no padrao BR para numero.
 * "1.000" -> 1000 | "1.234,56" -> 1234.56 | "9,90" -> 9.9
 * Number() nativo le "1.000" como 1 (ponto = decimal em JS): foi assim que um
 * cupom de 30% com teto de R$ 1.000 entrou na base com teto de R$ 1 e passou a
 * ser anunciado como se nao descontasse nada.
 */
function numeroBr(txt) {
  if (txt === null || txt === undefined) return null;
  const n = Number(String(txt).replace(/\./g, '').replace(',', '.'));
  return Number.isFinite(n) ? n : null;
}

/**
 * Ativa um cupom na conta, como o botao "Inserir codigo" da pagina de cupons.
 * Cupom capturado num grupo so vale nas suas compras depois de ativado.
 *
 * opcoes.permitirNaPausa: usado SO pela fila espacada (insercao-ml-auto.js),
 * que tem ritmo, teto diario e disjuntor proprios. Com CUPONS_ML_PAUSADO=1 o
 * sync e a leitura de "Meus cupons" continuam parados.
 */
export async function ativarCupomMl(codigo, opcoes = {}) {
  if (CUPONS_ML_PAUSADO && !opcoes.permitirNaPausa) throw new Error(ERRO_CUPONS_PAUSADO);
  const r = await chamarAff('https://www.mercadolivre.com.br/cupons/api/input-code', {
    method: 'POST',
    // A chave e coupon_input_code, capturada do proprio botao "Adicionar cupom".
    // Com "code" o ML responde INVALID_6 para QUALQUER entrada — inclusive para
    // cupom que esta ativo na conta, e ate para corpo vazio. O sync lia essa
    // recusa generica como prova de cupom vencido e desativava cupom bom.
    body: JSON.stringify({ coupon_input_code: String(codigo || '').trim().toUpperCase() }),
    headers: {
      'Origin': 'https://www.mercadolivre.com.br',
      'Referer': 'https://www.mercadolivre.com.br/cupons',
      'x-requested-with': 'XMLHttpRequest',
    },
  });
  const msg = r.corpo?.responseMessage || {};
  const texto = msg.text || '';
  // O texto e traduzido e muda; response_code e estavel e distingue os casos.
  // Todos vem com type:'error', ate o "ja adicionado" — o texto sozinho engana.
  //   PENDING    -> ja esta na conta (o que importa)
  //   SOLD_OUT   -> acabou; nao ha o que ativar
  //   INVALID_1  -> codigo nao existe
  //   INVALID_6  -> o ML nao entendeu o payload: problema nosso, nao do cupom
  //   EXPIRED_ACTION -> venceu, e a mensagem traz data e hora exatas
  const rc = r.corpo?.tracking?.event?.eventData?.response_code || '';
  // HTTP 403 sem response_code e limite de taxa, nao veredito sobre o cupom:
  // ~13 chamadas seguidas derrubam o endpoint, e ate cupom ativo na conta passa
  // a responder "Tivemos um problema". Tratar isso como recusa apagaria a base.
  const bloqueado = r.status === 403 || (!rc && /Tivemos um problema/i.test(texto));
  return {
    codigo,
    rc,
    ok: msg.type === 'success',
    // "ja foi adicionado" nao e falha: o cupom esta ativo, e o que importa.
    jaTinha: rc === 'PENDING' || /já foi adicionad/i.test(texto),
    esgotado: rc === 'SOLD_OUT' || /cupom esgotou/i.test(texto),
    expirado: rc === 'EXPIRED_ACTION',
    // Validade real vinda do proprio ML, com data e hora. Melhor fonte que a
    // pagina: funciona ate para card que esconde o prazo atras de "esgotando".
    venceuEm: rc === 'EXPIRED_ACTION' ? validadeDeVencimento(texto) : null,
    invalido: rc === 'INVALID_1' || (!rc && !bloqueado && /Confira se o cupom/i.test(texto)),
    // Nenhum destes diz nada sobre o cupom — nunca podem virar desativacao.
    payloadRejeitado: rc === 'INVALID_6',
    bloqueado,
    mensagem: texto,
    status: r.status,
  };
}

/** Le a pagina e devolve os cupons ativos do Mercado Livre. */
export async function lerCuponsAtivosMl(url = URL_CUPONS_ML) {
  if (CUPONS_ML_PAUSADO) throw new Error(ERRO_CUPONS_PAUSADO);
  const cookie = cookieAff();
  if (!cookie) throw new Error('ML_AFF_TOKEN nao configurado');
  const res = await fetch(url, {
    headers: {
      'Cookie': cookie,
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36',
      'Accept': 'text/html,application/xhtml+xml,*/*;q=0.8',
      'Accept-Language': 'pt-BR,pt;q=0.9',
    },
    redirect: 'follow',
    signal: AbortSignal.timeout(25000),
  });
  if (!res.ok) throw new Error('pagina de cupons respondeu HTTP ' + res.status);
  const html = await res.text();
  // Sem esta checagem a tela antibot virava "0 cupons lidos": o parser nao acha
  // nenhum card e o sync trata como se a conta nao tivesse cupom nenhum.
  if (htmlLogadoBloqueado(html)) {
    registrarAntibotLogadoMl(url);
    throw new Error('pagina de cupons bloqueada (antibot)');
  }
  registrarLogadaOkMl();
  return extrairCuponsPaginaMl(html);
}

/**
 * Extrai os cards de "Meus cupons" de um HTML ja em maos. Separado da leitura
 * para servir tambem ao HTML que a extensao Captura Tica le no Chrome do
 * operador (30/09/2026): a consulta de validade voltou sem o Railway tocar a
 * pagina do ML. Aceita HTML ou texto puro (o regex trabalha sobre o texto).
 */
export function extrairCuponsPaginaMl(html) {
  html = String(html || '');
  // Trabalha sobre o texto visivel aproximado: as classes do ML mudam com
  // frequencia, mas os rotulos ("Compra minima", "Limite de") sao estaveis.
  const texto = html.replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&').replace(/\s+/g, ' ');

  // O rotulo varia mais do que parece:
  //   "25% OFF com OFFPARACASA"      -> codigo em minusculo no "com"
  //   "18% OFF COM HORADOCUPOM"      -> "COM" maiusculo
  //   "18% OFF INTERNACIONAL"        -> codigo sem a palavra "com"
  //   "25% OFF em Itens para Casa"   -> SEM codigo: ativa por clique, nao por texto
  // Os dois primeiros formatos dao o codigo direto; o terceiro exige tratar a
  // ultima palavra como codigo; o quarto precisa ser ignorado, senao viraria um
  // cupom fantasma chamado "CASA".
  const re = /Cupom ativado de (?:(\d+)% OFF|R\$\s?([\d.,]+) OFF)\s+([^]{0,60}?)(?=Em produtos|Sem compra|Compra mínima|Cupom ativado de|$)/g;
  const achados = [];
  let semCodigo = 0;
  for (const m of texto.matchAll(re)) {
    const rotulo = (m[3] || '').trim();

    // Sem codigo digitavel: descricao em linguagem natural ("em Itens para Casa").
    // Nao entram na base (nao ha o que digitar), mas contam para conferir se a
    // leitura da pagina veio inteira.
    if (/^(em|para|de)\s/i.test(rotulo) || !rotulo) { semCodigo++; continue; }

    // Com "com"/"COM" o codigo vem depois; sem ele, o rotulo inteiro e o codigo.
    const mCom = rotulo.match(/\bcom\s+(.+)$/i);
    const bruto = (mCom ? mCom[1] : rotulo).trim();
    const codigo = bruto.replace(/\s+/g, '').toUpperCase();
    if (!/^[A-Z0-9]{4,30}$/.test(codigo)) continue;

    // Escopo do card: do rotulo ate o proximo "Cupom ativado de". Uma janela
    // fixa invadiria o card seguinte — foi assim que "Sem compra minima" de um
    // cupom virou minimo 0 em outro.
    const pos = m.index;
    const prox = texto.indexOf('Cupom ativado de', pos + m[0].length);
    const trecho = texto.slice(pos, prox === -1 ? pos + 320 : prox);
    const hhmmss = trecho.match(/Encerra em (\d{1,2}):(\d{2}):(\d{2})/);

    achados.push({
      codigo,
      tipo: m[1] ? 'pct' : 'reais',
      valor: numeroBr(m[1] || m[2]),
      minimo: /Sem compra mínima/i.test(trecho) ? 0
            : (numeroBr((trecho.match(/Compra mínima R\$\s?([\d.,]+)/) || [])[1]) || null),
      limite: numeroBr((trecho.match(/Limite de R\$\s?([\d.,]+)/) || [])[1]) || null,
      expiraEm: hhmmss
        ? new Date(Date.now() + ((+hhmmss[1]) * 3600 + (+hhmmss[2]) * 60 + (+hhmmss[3])) * 1000).toISOString()
        : null,
      venceTexto: (trecho.match(/Vence (?:em )?([^L]{2,24}?)(?=Conferir|Aplicar|Está|$)/) || [])[1]?.trim() || null,
      esgotando: /Está esgotando/.test(trecho),
    });
  }

  const porCodigo = new Map();
  for (const c of achados) {
    const ant = porCodigo.get(c.codigo);
    if (!ant || (c.minimo != null && ant.minimo == null)) porCodigo.set(c.codigo, c);
  }

  const mTotal = texto.match(/(\d+)\s+Cupons/);
  return {
    cupons: [...porCodigo.values()],
    semCodigo,
    totalDeclarado: mTotal ? Number(mTotal[1]) : null,
  };
}

/**
 * A pagina de cupons carrega parte dos cards por JS, entao uma leitura so
 * devolve incompleto. Os filtros da propria pagina servem de paginacao: cada um
 * traz um recorte, e a uniao cobre o total.
 */
const FILTROS_CUPONS_ML = [
  'https://www.mercadolivre.com.br/cupons/active',
  'https://www.mercadolivre.com.br/cupons/filter?about_to_expire=true',
  'https://www.mercadolivre.com.br/cupons/filter?most_used=true',
  'https://www.mercadolivre.com.br/cupons/filter?news=true',
];

export async function lerTodosCuponsMl() {
  if (CUPONS_ML_PAUSADO) throw new Error(ERRO_CUPONS_PAUSADO);
  const leituras = [];
  for (const url of FILTROS_CUPONS_ML) {
    try { leituras.push({ url, ...(await lerCuponsAtivosMl(url)) }); }
    catch (e) { leituras.push({ url, erro: e.message }); }
    await new Promise(r => setTimeout(r, 600));
  }
  return juntarLeiturasCuponsMl(leituras);
}

/** URLs de "Meus cupons" que, somadas, cobrem a conta (usadas pela extensao). */
export function urlsLeituraCuponsMl() { return FILTROS_CUPONS_ML.slice(); }

/**
 * Une as leituras das paginas de filtro: [{ url, cupons, semCodigo,
 * totalDeclarado } | { url, erro }] -> { cupons, semCodigo, totalDeclarado, fontes }.
 */
export function juntarLeiturasCuponsMl(leituras) {
  const porCodigo = new Map();
  let totalDeclarado = null;
  // Cards sem codigo digitavel nao entram na base, mas contam para saber se a
  // leitura da pagina veio inteira.
  let semCodigo = 0;
  const fontes = [];
  for (const r of leituras || []) {
    if (r.erro) { fontes.push({ url: r.url, erro: r.erro }); continue; }
    // So a pagina /active declara o total DOS SEUS cupons; as de filtro
    // mostram o contador do catalogo inteiro do ML (milhares), que nao serve
    // de referencia para saber se a leitura veio completa.
    if (String(r.url || '').split('?')[0].endsWith('/cupons/active')) {
      if (r.totalDeclarado) totalDeclarado = r.totalDeclarado;
      semCodigo = r.semCodigo || 0;
    }
    for (const c of r.cupons || []) {
      const ant = porCodigo.get(c.codigo);
      // Mantem a versao mais informativa (com minimo/limite/expiracao).
      if (!ant || (c.minimo != null && ant.minimo == null) || (c.expiraEm && !ant.expiraEm)) {
        porCodigo.set(c.codigo, c);
      }
    }
    fontes.push({ url: r.url, lidos: (r.cupons || []).length });
  }
  return { cupons: [...porCodigo.values()], semCodigo, totalDeclarado, fontes };
}


// ── VALIDADE ──────────────────────────────────────────────────────────────
// A pagina informa o vencimento em linguagem natural. Converter em data
// absoluta troca o TTL de 24h (chute) pela validade real do ML.

const DIAS_SEMANA = ['domingo','segunda','terça','quarta','quinta','sexta','sábado'];
const MESES = ['janeiro','fevereiro','março','abril','maio','junho','julho',
               'agosto','setembro','outubro','novembro','dezembro'];

function semAcento(s) {
  return String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
}

/**
 * "quarta-feira" -> proxima quarta, 23:59 (SP)
 * "1 de setembro" -> 01/09 do ano corrente (ou do proximo, se ja passou)
 * "hoje" / "amanhã" -> obvio
 */
export function validadeDeTexto(txt, agora = new Date()) {
  if (!txt) return null;
  const t = semAcento(txt).trim();

  // Fim do dia no fuso de Sao Paulo (UTC-3), nao no do servidor — o Railway roda
  // em UTC e um cupom expiraria 3h antes do que deveria.
  const fim = (d) => { d.setUTCHours(23 + 3, 59, 0, 0); return d.toISOString(); };

  if (/^hoje/.test(t))   return fim(new Date(agora));
  if (/^amanha/.test(t)) { const d = new Date(agora); d.setDate(d.getDate() + 1); return fim(d); }

  const mData = t.match(/(\d{1,2})\s+de\s+([a-z]+)/);
  if (mData) {
    const mes = MESES.findIndex(m => semAcento(m).startsWith(mData[2].slice(0, 4)));
    if (mes >= 0) {
      const d = new Date(agora.getFullYear(), mes, Number(mData[1]));
      // Data ja passada significa ano que vem.
      if (d.getTime() < agora.getTime() - 86400e3) d.setFullYear(d.getFullYear() + 1);
      return fim(d);
    }
  }

  const idx = DIAS_SEMANA.findIndex(d => t.startsWith(semAcento(d).slice(0, 5)));
  if (idx >= 0) {
    const d = new Date(agora);
    // Mesmo dia da semana significa daqui a 7 dias, nao hoje.
    let delta = (idx - d.getDay() + 7) % 7;
    if (delta === 0) delta = 7;
    d.setDate(d.getDate() + delta);
    return fim(d);
  }
  return null;
}


/**
 * "O cupom venceu em 12 de agosto às 23:59." -> ISO absoluto.
 * Vem do input-code quando o codigo ja passou do prazo. E a unica fonte que da
 * hora exata, entao vale mais que o texto da pagina.
 */
export function validadeDeVencimento(txt) {
  const t = semAcento(txt);
  const m = t.match(/venceu em (\d{1,2}) de ([a-z]+)(?:\s+as\s+(\d{1,2}):(\d{2}))?/);
  if (!m) return null;
  const mes = MESES.findIndex(x => semAcento(x).startsWith(m[2].slice(0, 4)));
  if (mes < 0) return null;

  const agora = new Date();
  // Data e hora sao de Sao Paulo (UTC-3) e o servidor roda em UTC.
  const montar = (ano) => new Date(Date.UTC(ano, mes, Number(m[1]),
    Number(m[3] ?? 23) + 3, Number(m[4] ?? 59), 0, 0));

  let d = montar(agora.getUTCFullYear());
  // "Venceu" e sempre passado: data no futuro so pode ser do ano anterior.
  if (d.getTime() > agora.getTime() + 86400e3) d = montar(agora.getUTCFullYear() - 1);
  return d.toISOString();
}


// ── VITRINE — MERCADO LIVRE ───────────────────────────────────────────────
// Mesmo contrato da vitrine da Amazon e da Shopee: no cadastro guardamos so o
// identificador (MLB), o nome e a URL canonica. Preco, estoque e link de
// afiliado sao resolvidos no instante do disparo, porque preco salvo envelhece
// e anunciar preco que nao existe mais e o erro que este pipeline evita.

/** Nome legivel a partir do slug da URL, sem gastar rede no cadastro. */
function nomeDoSlugMl(url) {
  try {
    const caminho = decodeURIComponent(new URL(url).pathname);
    // /espumante-...-750ml/p/MLB18308612   (pagina de catalogo)
    // /MLB-1234567890-nome-do-produto-_JM  (anuncio)
    // /parafusadeira-...-baterias/up/MLBU5112746543  (produto de usuario)
    let m = caminho.match(/^\/([^\/]+)\/(?:p|up)\/MLBU?\d/i);
    if (!m) m = caminho.match(/^\/MLB-?\d{6,}-(.+?)(?:-_JM)?\/?$/i);
    if (!m) return '';
    const s = m[1].replace(/[-_]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120);
    return s ? s[0].toUpperCase() + s.slice(1) : '';
  } catch (e) { return ''; }
}

/**
 * Resolve uma linha colada pelo operador na vitrine. Aceita "nome | link" ou so
 * o link, em qualquer formato do ML: /p/ de catalogo, /MLB-.../ de anuncio,
 * encurtado (meli.la) ou perfil social de outro afiliado.
 */
export async function resolverLinhaVitrineMl(linha) {
  const bruto = String(linha || '').trim();
  if (!bruto) return null;

  let nomeManual = '', url = bruto;
  const sep = bruto.match(/^(.*?)\s*[|;]\s*(https?:\/\/\S+)$/);
  if (sep) { nomeManual = sep[1].trim(); url = sep[2].trim(); }
  else {
    const m = bruto.match(new RegExp(REGEX_URL_ML.source, 'i'));
    if (!m) return { erro: 'sem link do Mercado Livre', linha: bruto };
    url = m[0].replace(/[)\]}.,;!]+$/, '');
  }

  // idProdutoMl, nao idDeUrl: idDeUrl ignora o catalogo unificado (/up/MLBU),
  // e o link caia aqui como se fosse encurtador — cascata anonima e recusa com
  // "nao foi possivel identificar o produto" (29/09, malas /up/MLBU).
  let alvo = url;
  if (!idProdutoMl(alvo)) {
    try { alvo = await resolverEncurtadorMl(alvo); }
    catch (e) { return { erro: 'encurtador nao respondeu: ' + e.message, linha: bruto }; }
  }

  // Link de afiliado de terceiro abre o perfil social do divulgador, nao o
  // produto — o item certo esta no botao "Ir para produto".
  if (/\/social\//i.test(alvo)) {
    try {
      const prod = await produtoDePerfilSocial(alvo);
      if (!prod) return { erro: 'perfil social sem produto identificavel', linha: bruto };
      alvo = prod.url;
      if (!nomeManual && prod.titulo) nomeManual = prod.titulo;
    } catch (e) { return { erro: 'perfil social: ' + e.message, linha: bruto }; }
  }

  const id = idProdutoMl(alvo);
  if (!id) return { erro: 'nao foi possivel identificar o produto', linha: bruto };

  // Tracking colado pelo navegador (?pdp_filters, #position) nao identifica o
  // produto e quebra o casamento com a origin_url que o painel devolve.
  const canonica = urlCanonicaMl(alvo);

  // Titulo real da pagina. Se o cookie estiver fora, cai no slug em vez de
  // recusar o cadastro: o disparo tenta de novo e reporta o erro la.
  // Primeiro so pela API (resposta em ~1 s). A pagina pela extensao custa ate
  // ML_PAGINA_ESPERA_MS (20 s) por link: com 12 links colados o cadastro
  // levava 4 min e o painel ficava parado em "Resolvendo…" (10/11/2026). A
  // pagina so e pedida quando a API nao devolve titulo (anuncio classico).
  let titulo = '';
  try { titulo = (await buscarDadosProdutoMl(canonica, { semPagina: true }))?.titulo || ''; }
  catch (e) { /* anuncio fora da API: tenta a pagina abaixo */ }
  if (!titulo) {
    try { titulo = (await buscarDadosProdutoMl(canonica))?.titulo || ''; }
    catch (e) { console.warn('[ML] Vitrine — sem titulo da pagina:', e.message); }
  }

  // Nome manual que e so o comeco do titulo real e recorte de captura, nao
  // escolha do operador — a extensao corta em ~180 chars. Nesse caso o titulo
  // da pagina vence, senao "...12V Displa" ficaria gravado na base e sairia
  // assim na mensagem. Nome manual de verdade (diferente do inicio do titulo)
  // continua vencendo.
  const recorte = (a, b) => {
    const n = s => String(s || '').toLowerCase().normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '').replace(/\s+/g, ' ').trim();
    const x = n(a), y = n(b);
    // Piso de 100 chars: nome curto e escolha do operador, nunca recorte. So
    // titulo longo perto do teto da extensao (~180) entra nesta regra.
    return x.length >= 100 && y.length > x.length && y.startsWith(x.slice(0, 60));
  };
  const nomeBase = recorte(nomeManual, titulo) ? titulo : nomeManual;
  const nome = nomeBase || titulo || nomeDoSlugMl(canonica) || nomeDoSlugMl(url) || ('Produto ' + id);
  return { asin: id, nome, url: canonica, loja: 'Mercado Livre' };
}

const NOME_PROVISORIO_ML = /^Produto MLB\d+$/;

/**
 * Ultima fonte de preco para anuncio classico colado a mao no painel.
 *
 * O caminho: gera o NOSSO link de afiliado para a URL e le o card no NOSSO
 * perfil social. O createLink nao devolve dado nenhum de produto — mas o
 * short_url que ele cria aponta para /social/{nossa-conta}?ref=..., e essa
 * pagina renderiza o card do item compartilhado, com preco, preco-de e frete.
 * Verificado em producao: o nosso perfil traz o card igual ao de terceiro.
 *
 * So vale para o fluxo da vitrine, onde o link de afiliado seria gerado logo
 * em seguida de qualquer forma. No radar isso NAO se aplica: la o link ja chega
 * como perfil social e o card e colhido na resolucao, sem gerar nada.
 *
 * A geracao usa o mesmo titulo que o fluxo usaria adiante, entao a etiqueta de
 * nicho sai igual e a segunda chamada ao painel e idempotente.
 */
export async function dadosPeloNossoLinkMl(url, titulo = '') {
  const mapa = await gerarLinksAfiliadoMl([url], { titulos: { [url]: titulo || '' } });
  const info = mapa.get(url) || mapa.get(idDeUrl(url)) || {};
  if (!info.link) throw new Error(info.erro || 'painel de afiliados nao devolveu link para esta URL');
  const r = await resolverLinkMlComCard(info.link);
  if (!r.card?.preco) throw new Error('o card do nosso perfil social nao trouxe preco para este anuncio');
  const card = { ...r.card, titulo: r.card.titulo || r.titulo || titulo || null };
  return { dados: { ...(await dadosDoCardSocial(card)), urlFinal: r.url, fonte: 'nosso-perfil-social' },
           link: info.link, linkLongo: info.linkLongo, codigoBusca: info.codigoBusca };
}

/**
 * Monta as mensagens da vitrine para itens do ML no momento do disparo: gera o
 * link de afiliado, le preco e estoque da pagina agora, aplica o cupom (o
 * informado no disparo vence o vinculado ao produto) e renderiza o template.
 * Nada e enviado aqui — devolve { prontos, descartados }.
 */
/**
 * URL do catalogo /p/ ja aberta na oferta cujo preco foi lido (pdp_filters).
 * So para catalogo MLB com item conhecido; /up/MLBU nao aceita o filtro.
 * Null quando nao se aplica — quem chama segue com a URL original.
 */
export function urlOfertaCatalogoMl(url, dados) {
  const cat = String(dados?.catalogoId || '').toUpperCase();
  const item = String(dados?.itemId || '').toUpperCase();
  if (!/^MLB\d{5,}$/.test(cat) || !/^MLB\d{5,}$/.test(item)) return null;
  const m = String(url || '').match(/\/p\/(MLB\d{5,})/i);
  if (m && m[1].toUpperCase() !== cat) return null;
  return 'https://www.mercadolivre.com.br/p/' + cat + '?pdp_filters=item_id%3A' + item;
}

export async function montarOfertasMlVitrine(itens, codigoCupom = null, opcoes = {}) {
  const prontos = [], descartados = [];

  for (const salvo of itens) {
    // Item cadastrado antes da correcao do link patrocinado ficou com a URL do
    // contador gravada (sem query, sem MLB). Nesse caso vale o asin salvo.
    const urlSalva = (salvo.url && !RE_RASTREADOR_ML.test(salvo.url)) ? salvo.url : '';
    const bruta = urlSalva || urlProdutoDeRastreadorMl(salvo.asin)
               || ('https://www.mercadolivre.com.br/p/' + salvo.asin);
    let url = urlCanonicaMl(bruta);

    // Dados ANTES do createLink, pelas mesmas razoes do radar (processarTextoMl):
    // nao queimar etiqueta de nicho em item que vai ser descartado — e porque
    // a leitura resolve o link curto. O asin salvo vai junto: na vitrine ele
    // costuma ser o id de catalogo, que e o que o fallback pela API aceita.
    // Catalogo que ninguem vende nao sai, nem pelo card do perfil social (que
    // mostra preco antigo de produto indisponivel). Ver CATALOGO SEM OFERTA.
    const _catSo = idCatalogoMl(salvo.asin, urlSalva || bruta);
    if (_catSo && await catalogoSemOfertaMl(_catSo)) {
      descartados.push({ asin: salvo.asin, nome: salvo.nome,
        motivo: 'indisponivel na loja: catalogo ' + _catSo + ' sem oferta ativa' });
      continue;
    }

    let dados;
    try { dados = await buscarDadosProdutoMl(bruta, { id: salvo.asin, motivoPagina: opcoes.motivoPagina }); }
    catch (e) {
      // Oferta suspeita no catalogo: descarta de vez. O card do nosso link abre
      // o MESMO catalogo e mostraria o mesmo anuncio — nao e caminho alternativo.
      if (e?.ofertaSuspeita) {
        descartados.push({ asin: salvo.asin, nome: salvo.nome, motivo: e.message, ofertaSuspeita: e.ofertaSuspeita });
        continue;
      }
      // Anuncio classico colado a mao: sem perfil de terceiro para ler, sem
      // catalogo na API e sem pagina. Sobra passar pelo nosso proprio link.
      try {
        const viaNosso = await dadosPeloNossoLinkMl(url, salvo.nome || '');
        dados = viaNosso.dados;
        console.log('[ML] ' + salvo.asin + ' — preco pelo card do NOSSO perfil social: R$ ' + dados.preco);
      } catch (e2) {
        descartados.push({ asin: salvo.asin, nome: salvo.nome,
          motivo: 'dados do produto: ' + e.message + ' — e pelo nosso link: ' + e2.message });
        continue;
      }
    }

    // Link curto (meli.la, /sec/) nao entra no createLink: o painel responde
    // "URL Invalid.". 58 dos 72 itens ML da vitrine estavam assim, e nenhum
    // envio ML por lista aconteceu em agosto por causa disso. Vai a pagina do
    // produto resolvida ou, se a leitura veio da API, a URL canonica do catalogo.
    if (RE_ENCURTADOR_ML.test(url)) {
      if (dados.catalogoId) url = 'https://www.mercadolivre.com.br/p/' + dados.catalogoId;
      else if (dados.urlFinal && idProdutoMl(dados.urlFinal) && !RE_ENCURTADOR_ML.test(dados.urlFinal)) {
        url = urlCanonicaMl(dados.urlFinal);
      }
    }

    // NOME REAL OU NADA. "Produto MLB..." e so um marcador de cadastro (a
    // pagina nao respondeu e o slug nao foi reconhecido) — nunca pode chegar ao
    // grupo. Ordem: titulo lido agora > nome salvo de verdade > slug da URL.
    // Achou nome melhor, grava na vitrine para o proximo disparo ja nascer certo.
    const nomeSalvo = NOME_PROVISORIO_ML.test(salvo.nome || '') ? '' : (salvo.nome || '');
    const nomeReal = (dados.titulo || '').trim() || nomeSalvo
      || nomeDoSlugMl(salvo.url || '') || nomeDoSlugMl(dados.urlFinal || '') || nomeDoSlugMl(bruta);
    if (!nomeReal) {
      descartados.push({ asin: salvo.asin, nome: salvo.nome,
        motivo: 'sem nome do produto (so o provisorio ' + (salvo.nome || salvo.asin) + ') — cadastre como "Nome | link"' });
      continue;
    }
    if (nomeReal !== salvo.nome && !nomeSalvo) {
      try { salvarItemVitrine({ asin: salvo.asin, nome: nomeReal }); }
      catch (e) { console.warn('[ML] Vitrine — nao gravou nome corrigido de ' + salvo.asin + ':', e.message); }
    }

    let links;
    // O nome salvo na vitrine e o que da a categoria — e por isso que o item
    // cadastrado sai com a etiqueta do nicho e o link cru capturado num grupo
    // (que chega sem titulo) cai no balde geral.
    //
    // LINK FIXADO NA OFERTA (24/10/2026): catalogo /p/ sem vendedor ganhador
    // abre so "Ver opcoes de compra", sem preco (kit Quicko MLB67445153: uma
    // oferta de R$ 31,99 na API, pagina sem valor). A API nao informa o buy box
    // (buy_box_winner vem nulo ate em produto que mostra preco), entao o link
    // passa a apontar para a OFERTA de onde saiu o preco: /p/{id}?pdp_filters=
    // item_id:{item}, que abre com preco e botao Comprar (conferido no Chrome).
    // Se o painel de afiliados recusar a URL com parametro, volta a do catalogo.
    const urlOferta = urlOfertaCatalogoMl(url, dados);
    // Ultima tentativa (06/11/2026): URL canonica montada pelo id. Link salvo
    // em formato que o painel recusa ("URL Invalid.": curto /sec/, meli.la nao
    // resolvido, slug estranho) deixava o alerta de preco do pedido 7653 sem
    // link, com o anuncio no ar. Pelo id: /p/MLB (catalogo) ou /MLB-<n> (classico).
    let urlPorId = null;
    try { urlPorId = urlProdutoDeRastreadorMl(dados.itemId && !dados.catalogoId ? dados.itemId : (idProdutoMl(url) || salvo.asin)); } catch (e) { urlPorId = null; }
    if (urlPorId && RE_ENCURTADOR_ML.test(urlPorId)) urlPorId = null;
    const tentativas = [...new Set([urlOferta, url, urlPorId].filter(Boolean))];
    let r = null, erroPainel = null;
    for (const alvo of tentativas) {
      try { links = await gerarLinksAfiliadoMl([alvo], { titulos: { [alvo]: nomeReal } }); }
      catch (e) { erroPainel = e; continue; }
      r = links.get(alvo) || links.get(salvo.asin) || links.get(idDeUrl(alvo)) || { erro: 'sem resposta do painel' };
      if (!r.erro) break;
      if (alvo === urlOferta) console.warn('[ML] ' + salvo.asin + ' — painel recusou o link fixado na oferta ('
        + r.erro + '); usando o link do catalogo');
      else if (alvo !== tentativas[tentativas.length - 1]) console.warn('[ML] ' + salvo.asin + ' — painel recusou ' + alvo
        + ' (' + r.erro + '); tentando pela URL do id');
    }
    if (!r && erroPainel) {
      descartados.push({ asin: salvo.asin, nome: salvo.nome, motivo: 'painel de afiliados: ' + erroPainel.message });
      continue;
    }
    if (!r || r.erro) { descartados.push({ asin: salvo.asin, nome: salvo.nome, motivo: (r && r.erro) || 'sem resposta do painel' }); continue; }

    // Preco do ANUNCIO lido na pagina (06/11/2026). O bloco de cupons da pagina
    // traz o preco sobre o qual o cupom vale — o que o cliente ve em destaque,
    // em geral o do Pix — e a API pode ter devolvido o de outros meios ou de
    // outra oferta do catalogo (pedido 5142: API R$ 459, anuncio R$ 445,23,
    // com o FAVORITO R$ 378,45 na pagina; a mensagem saia com R$ 390,15).
    // Vale so quando e menor e ate 10% abaixo: diferenca maior e outro anuncio.
    if (dados.fontePagina === 'extensao' && Array.isArray(dados.cuponsPagina)) {
      const base = Number((dados.cuponsPagina.find(c => Number(c.precoBase) > 0) || {}).precoBase) || 0;
      if (base > 0 && dados.preco > 0 && base < dados.preco && (dados.preco - base) / dados.preco <= 0.10) {
        console.log('[ML] ' + salvo.asin + ' — preco do anuncio na pagina R$ ' + base + ' (API R$ ' + dados.preco + ')');
        dados = { ...dados, precoApi: dados.preco, preco: base };
      }
    }

    const p = {
      asin: salvo.asin, id: salvo.asin,
      titulo: nomeReal,
      marca: dados.marca || '',
      imagemUrl: dados.imagem || await imagemPeloNossoLinkMl(r.link),
      link: r.link,                 // meli.la curto, com atribuicao
      linkLongo: r.linkLongo,
      codigoBusca: r.codigoBusca,
      preco: dados.preco,
      precoTexto: dados.preco ? 'R$ ' + dados.preco.toFixed(2).replace('.', ',') : null,
      precoDe: dados.precoDe,
      precoDeFonte: dados.precoDeFonte || null,
      precoDeTexto: dados.precoDe ? 'R$ ' + dados.precoDe.toFixed(2).replace('.', ',') : null,
      desconto: (dados.precoDe && dados.preco && dados.precoDe > dados.preco)
        ? Math.round((1 - dados.preco / dados.precoDe) * 100) : 0,
      disponivel: dados.disponivel,
      vendedor: dados.vendedor,
      nota: dados.nota, avaliacoes: dados.avaliacoes,
      vendas: null, dealTermina: null, ehDeal: false,
      trilha: dados.trilha || null,
      loja: 'Mercado Livre',
    };

    const nome = nomeSalvo || p.titulo;

    if (!p.preco)      { descartados.push({ asin: salvo.asin, nome, motivo: 'sem preco na pagina' }); continue; }
    if (!p.disponivel) { descartados.push({ asin: salvo.asin, nome, motivo: 'produto pausado ou sem estoque' }); continue; }

    // Cupom do disparo vence o vinculado; sem nenhum dos dois, entra o do anuncio.
    // 'auto' e escolha automatica, nao ordem: o cupom que o operador vinculou ao
    // produto vence o automatico. Cupom fixo do disparo vence tudo; 'nenhum' sai
    // sem cupom mesmo quando o item tem vinculo.
    // 'pagina' (avisos de preco, 06/11/2026): so o cupom que o anuncio
    // declara, inclusive o sem codigo; nunca escolhe um cupom da base.
    const soPagina = codigoCupom === 'pagina';
    const semCupom = codigoCupom === 'nenhum';
    const codigo = semCupom ? null
                 : soPagina ? 'auto'
                 : (codigoCupom && codigoCupom !== 'auto') ? codigoCupom
                 : (salvo.cupom || codigoCupom);
    let cupom = null, avisoCupom = null;

    // O cupom que o proprio anuncio declara. Vale para 'auto' e para o disparo
    // sem cupom escolhido — nos dois casos ninguem nomeou um cupom especifico, e
    // o anuncio e a fonte mais confiavel: o ML ja conferiu categoria, vendedor e
    // teto para ESTE item. Um codigo escolhido a mao pelo operador nao e
    // sobrescrito: ali a decisao e dele.
    const daPagina = (!semCupom && (!codigo || codigo === 'auto'))
      ? resolverCupomPaginaMl(dados.cuponsPagina, p.preco)
      : { cupom: null, aviso: null };

    if (daPagina.cupom) {
      cupom = daPagina.cupom;
    } else if (codigo === 'auto' && soPagina) {
      avisoCupom = 'o anuncio nao mostrou cupom nesta leitura';
    } else if (codigo === 'auto') {
      const m = melhorCupomAplicavel('Mercado Livre', p.preco);
      if (m) cupom = { reg: m.reg, desconto: m.desconto, citado: true };
      else avisoCupom = 'nenhum cupom do Mercado Livre vigente se aplica a este preco';
    } else if (codigo) {
      const reg = cupomPorCodigo('Mercado Livre', codigo);
      if (!reg)                    avisoCupom = 'cupom ' + codigo + ' nao esta na base (Mercado Livre)';
      else if (!cupomVigente(reg)) avisoCupom = 'cupom ' + codigo + ' expirado ou inativo';
      else {
        const desconto = calcularDesconto(reg, p.preco);
        if (desconto > 0) cupom = { reg, desconto, citado: true };
        else avisoCupom = 'cupom ' + codigo + ' nao se aplica a este preco';
      }
    }

    if (!cupom && daPagina.aviso) avisoCupom = daPagina.aviso.motivo +
      ' (' + daPagina.aviso.percentual + ')';

    prontos.push({
      asin: salvo.asin, nome, produto: p,
      cupom: cupom
        ? { codigo: cupom.codigo ?? cupom.reg?.codigo ?? null, desconto: cupom.desconto,
            daPagina: !!cupom.daPagina, semCodigo: !!cupom.semCodigo,
            segmentado: !!cupom.segmentado, naoResgatado: !!cupom.naoResgatado,
            ambiguo: !!cupom.ambiguo, idCampanhaLoja: cupom.idCampanhaLoja || null }
        : null,
      avisoCupom,
      precoFinal: cupom ? Math.max(0, p.preco - cupom.desconto) : p.preco,
      mensagem: formatarOfertaMl(p, { cupom, rastrear: opcoes.rastrear }),
    });
    await new Promise(r2 => setTimeout(r2, 400));
  }
  return { prontos, descartados };
}

// ── DIAGNOSTICO DE CUPOM NA PAGINA DO PRODUTO ─────────────────────────────
// Passo 1 da leitura de cupom no PDP. Aqui nao ha parser nem casamento com a
// base: a funcao so despeja tudo que a pagina fala sobre cupom, para que o
// parser definitivo (extrairCupomMl) seja escrito contra o formato REAL em vez
// de contra um chute sobre nomes de chave.
//
// Tres frentes, porque o ML pode publicar o cupom em qualquer uma delas:
//   1. JSON-LD  — contrato estavel, mas raramente carrega promocao
//   2. estado embutido (__PRELOADED_STATE__ / __NEXT_DATA__) — onde o cupom
//      costuma viver, inclusive com codigo que a tela nao mostra
//   3. DOM/texto — a pilula visivel ("R$ 20 OFF com cupom")
//
// A query string e preservada inteira de proposito: pdp_filters=deal%3A... muda
// o preco exibido, e dropar isso faria o diagnostico ler o preco cheio.

const JANELA_CUPOM = 400;   // chars de contexto ao redor de cada ocorrencia
const MAX_OCORRENCIAS = 40; // teto para a resposta nao virar um dump de 2 MB

function janelasDeTexto(texto, regex, janela = JANELA_CUPOM, max = MAX_OCORRENCIAS) {
  const achados = [];
  const re = new RegExp(regex.source, regex.flags.includes('g') ? regex.flags : regex.flags + 'g');
  let m;
  while ((m = re.exec(texto)) !== null && achados.length < max) {
    const ini = Math.max(0, m.index - janela);
    const fim = Math.min(texto.length, m.index + m[0].length + janela);
    achados.push({ pos: m.index, trecho: texto.slice(ini, fim) });
    if (m.index === re.lastIndex) re.lastIndex++;
  }
  return achados;
}

/**
 * Despeja tudo que a pagina do produto diz sobre cupom.
 * Retorna tambem o preco lido, para conferir se o JSON-LD ja vem com o cupom
 * abatido — se vier, subtrair de novo publicaria um preco inexistente.
 */
export async function dumpCupomMl(url, opcoes = {}) {
  // Diagnostico tambem abre pagina publica. Exige ?forcar=1 para nao virar a
  // porta dos fundos da politica num momento de pressa.
  if (ML_SO_API && !opcoes.forcar) {
    throw new Error(ERRO_SO_API + ' — use ?forcar=1 para abrir mesmo assim');
  }
  const cookie = cookieAff();
  if (!cookie) throw new Error('ML_AFF_TOKEN nao configurado');

  let alvo = String(url || '').trim();
  if (!alvo) throw new Error('passe a url do produto');
  try { alvo = await resolverLinkMl(alvo); } catch (e) { /* segue com a original */ }

  const res = await fetch(alvo, {
    headers: {
      'Cookie': cookie,
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36',
      'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'pt-BR,pt;q=0.9',
    },
    redirect: 'follow',
    signal: AbortSignal.timeout(25000),
  });
  const html = await res.text();

  // Se caiu na tela antibot, todo o resto do dump seria lixo — avisa e para.
  const bloqueado = /suspicious-traffic|Para continuar, confirme que|captcha/i.test(html);

  // ── Frente 1: JSON-LD ───────────────────────────────────────────────────
  const ld = extrairLdProduto(html);
  const oferta = ld?.offers ? (Array.isArray(ld.offers) ? ld.offers[0] : ld.offers) : null;
  const ldBrutos = [];
  for (const m of html.matchAll(REGEX_LD_JSON)) {
    if (/cupom|coupon/i.test(m[1])) ldBrutos.push(m[1].trim().slice(0, 3000));
  }

  // ── Frente 2: estado embutido ───────────────────────────────────────────
  // Nomes de chave que contenham "coupon"/"cupom" revelam o schema sem precisar
  // parsear o estado inteiro, que passa facil de 1 MB.
  const chaves = [...new Set(
    [...html.matchAll(/"([A-Za-z0-9_]*(?:coupon|cupom)[A-Za-z0-9_]*)"\s*:/gi)].map(m => m[1])
  )].slice(0, 60);

  const ocorrenciasJson = janelasDeTexto(html, /"[A-Za-z0-9_]*(?:coupon|cupom)[A-Za-z0-9_]*"\s*:/i);

  // ── Frente 3: texto visivel ─────────────────────────────────────────────
  const textoVisivel = html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const ocorrenciasTexto = janelasDeTexto(textoVisivel, /cupom|coupon/i, 200, 20);

  // Percentuais/valores anunciados perto da palavra cupom — o sinal que o
  // casamento por (tipo, valor) vai usar caso o codigo nao apareca.
  const sinais = [...new Set([
    ...[...textoVisivel.matchAll(/(\d{1,2})\s*%\s*(?:OFF|de desconto)[^.]{0,40}cupom/gi)].map(m => m[1] + '%'),
    ...[...textoVisivel.matchAll(/cupom[^.]{0,40}?(\d{1,2})\s*%/gi)].map(m => m[1] + '%'),
    ...[...textoVisivel.matchAll(/R\$\s?([\d.,]+)\s*(?:OFF|de desconto)[^.]{0,40}cupom/gi)].map(m => 'R$ ' + m[1]),
    ...[...textoVisivel.matchAll(/cupom[^.]{0,40}?R\$\s?([\d.,]+)/gi)].map(m => 'R$ ' + m[1]),
  ])];

  return {
    url: alvo,
    id: idDeUrl(alvo),
    httpStatus: res.status,
    bloqueado,
    tamanhoHtml: html.length,
    // Confere a armadilha do preco: se este valor ja estiver com cupom abatido,
    // o parser NAO pode subtrair de novo.
    precoLdJson: Number(oferta?.price ?? oferta?.lowPrice) || null,
    descontoDeclarado: descontoDeclaradoNoHtml(html),
    temPalavraCupom: /cupom|coupon/i.test(html),
    chavesJsonComCupom: chaves,
    sinaisDeValor: sinais,
    jsonLdComCupom: ldBrutos,
    ocorrenciasJson,
    ocorrenciasTexto,
  };
}

// ── CUPOM ANUNCIADO NA PAGINA DO PRODUTO ──────────────────────────────────
// Diagnostico confirmou o formato: o estado embutido traz
//   "coupons":{"coupons":[{ "label":"25% OFF ao comprar. Você economiza R$ 16,5.",
//                           "status":"redeemed", "amount_type":"percentage",
//                           "amount":25, "campaign_id":"14022492",
//                           "type":"APPLIED_COUPON" }]}
// Sem codigo digitavel — so o beneficio e o id da campanha. O JSON-LD nao fala
// de cupom, entao esta e a fonte unica.
//
// Confirmado tambem que o preco do JSON-LD e ANTES do cupom (66 x 25% = 16,50,
// o mesmo valor que o proprio ML declara economizar), logo pode subtrair.

/** Recorta um {...} ou [...] equilibrado a partir de uma posicao, respeitando strings. */
function fatiarJsonBalanceado(texto, inicio) {
  const abre = texto[inicio];
  const fecha = abre === '[' ? ']' : '}';
  let nivel = 0, emString = false, escape = false;
  for (let i = inicio; i < texto.length; i++) {
    const c = texto[i];
    if (escape) { escape = false; continue; }
    if (c === '\\') { escape = true; continue; }
    if (c === '"') { emString = !emString; continue; }
    if (emString) continue;
    if (c === abre) nivel++;
    else if (c === fecha && --nivel === 0) return texto.slice(inicio, i + 1);
  }
  return null;
}

function normalizarCupomPagina(c) {
  const valor = Number(c?.amount) || 0;
  if (!valor) return null;
  const tipo = String(c.amount_type || '').toLowerCase() === 'percentage' ? 'pct' : 'reais';
  // O ML ja calculou quanto o cupom vale em R$ neste item, aplicando minimo,
  // teto, categoria e vendedor — regras que a base nao consegue modelar.
  const m = String(c.label || '').match(/economiza\s*R\$\s*([\d.]*\d(?:,\d+)?)/i);
  const descontoMl = m ? Number(m[1].replace(/\./g, '').replace(',', '.')) : null;
  return {
    idCampanhaLoja: c.campaign_id ? String(c.campaign_id) : null,
    tipo, valor,
    descontoMl: Number.isFinite(descontoMl) && descontoMl > 0 ? descontoMl : null,
    status: c.status || null,      // 'redeemed' = ja resgatado nesta conta
    tipoMl: c.type || null,
    label: c.label || null,
  };
}

const MARCA_CUPONS_ML = '"coupons":{"coupons":[';

// ── FORMATO NOVO DO CUPOM NA PAGINA (06/11/2026) ──────────────────────────
// O ML passou a mostrar o cupom como pilula de preco final ("R$ 351,9 com
// Cupom") e a lista "coupons":{"coupons":[...]} veio com amount:0 — o
// normalizador antigo descartava a entrada e TODA conferencia dava
// "sem cupom" (pedido 8503: Airfryer Philips MLB62495595, 15% ate R$ 200, so
// aparecia na pagina). Os numeros de verdade estao no bloco
// "benefits":{..., "coupons":[{ id, status, restrictions, base_price,
// partial_price, discount:{mode, value, cap, applied_amount} }]}. O id e o
// mesmo campaign_id da lista antiga, entao o casamento com a base nao muda.
const MARCA_BENEFICIOS_ML = '"benefits":{';

// Compra minima declarada no cupom (06/11/2026, pedido 6281). A restricao
// MIN_PURCHASE so DESCREVE a regra ("compra minima R$ 129"); nao diz que ela
// deixou de ser cumprida. O valor vem do objeto da restricao ou do texto.
function minimoDoCupomPaginaMl(c) {
  for (const r of (Array.isArray(c?.restrictions) ? c.restrictions : [])) {
    if (!r || typeof r !== 'object') continue;
    for (const v of [r.value?.value, r.value, r.amount?.value, r.amount, r.min_amount?.value, r.min_amount, r.min_purchase?.value]) {
      const n = Number(v);
      if (Number.isFinite(n) && n > 0) return n;
    }
  }
  const m = JSON.stringify(c || {}).match(/m[ií]nim[ao][^R"]{0,20}R\$\s*([\d.]*\d(?:,\d+)?)/i);
  const n = m ? Number(m[1].replace(/\./g, '').replace(',', '.')) : NaN;
  if (Number.isFinite(n) && n > 0) return n;
  // 27/12/2026: o minimo tambem vem so no label ("Compre R$ 49 e ganhe R$ 10 OFF",
  // "Em compras acima de R$ 49"), com restrictions vazio.
  const m2 = String(c?.label || '').match(/(?:compre|comprando|compras?\s+(?:acima\s+de|a\s+partir\s+de|de))\s*R\$\s*([\d.]*\d(?:,\d+)?)/i);
  const n2 = m2 ? Number(m2[1].replace(/\./g, '').replace(',', '.')) : NaN;
  return Number.isFinite(n2) && n2 > 0 ? n2 : null;
}

const FONTES_CUPOM_ML = new Set(['meli_coupon', 'lightning_coupon']);

function normalizarCupomBeneficioMl(c) {
  const d = c?.discount;
  // Fontes de cupom do ML (06/11/2026, pedido 5142): alem do 'meli_coupon', o
  // cupom relampago vem como 'lightning_coupon' (pilula "R$ 367,63 com Cupom",
  // "Encerra em 00:01:17", sem codigo, 20% ate R$ 80) e era descartado — a
  // conferencia respondia "sem cupom". O Pix ('pix', payment_discount) nao e
  // cupom: fica de fora e e lido por extrairPixMl.
  const fonte = String(c?.source || 'meli_coupon').toLowerCase();
  if (!d || !FONTES_CUPOM_ML.has(fonte)) return null;
  const valor = Number(d.value) || 0;
  if (!valor) return null;
  const tipo = String(d.mode || '').toLowerCase() === 'percentage' ? 'pct' : 'reais';
  const aplicado = Number(d.applied_amount?.value);
  const status = String(c.status || '').toLowerCase();
  // Restricao declarada (minimo de compra etc.) vai no tipoMl para o filtro de
  // MIN_PURCHASE de quem chama continuar valendo.
  const restricoes = (Array.isArray(c.restrictions) ? c.restrictions : [])
    .map(r => typeof r === 'string' ? r : (r?.type || r?.id || '')).filter(Boolean);
  // 27/12/2026: o ML diz quando o cupom NAO vale para este anuncio — status
  // 'not_applicable' ou reason 'minimum_purchase_not_met'
  // (cupom "Compre R$ 49 e ganhe R$ 10 OFF" num produto de R$ 37,75). Entra
  // como NOT_MIN no tipoMl, que os filtros de quem chama ja barram.
  const motivoMl = String(c.reason || '').toLowerCase();
  const naoAplicavel = status === 'not_applicable' || /not_met|not_applicable|not_eligible|ineligible/.test(motivoMl);
  return {
    minimo: minimoDoCupomPaginaMl(c),
    idCampanhaLoja: c.id ? String(c.id) : null,
    tipo, valor,
    descontoMl: Number.isFinite(aplicado) && aplicado > 0 ? aplicado : null,
    teto: Number(d.cap?.value) > 0 ? Number(d.cap.value) : null,
    precoBase: Number(c.base_price?.value) > 0 ? Number(c.base_price.value) : null,
    precoFinal: Number(c.partial_price?.value) > 0 ? Number(c.partial_price.value) : null,
    // 'applied' = ja esta na conta (equivale ao 'redeemed' do formato antigo).
    status: status === 'applied' ? 'redeemed' : (status || null),
    tipoMl: [naoAplicavel ? 'NOT_MIN' : '', ...(restricoes.length ? restricoes : [c.type || ''])].filter(Boolean).join(',') || null,
    label: c.label || null,
    relampago: fonte === 'lightning_coupon',
  };
}

// ── CUPOM PRIVADO DA CONTA DO OPERADOR (27/12/2026) ────────────────────────
// A pagina e lida com os cookies do Chrome do operador, entao cupom que so a
// conta dele tem aparece em TODO anuncio como se fosse do anuncio. Caso: cupom
// "Multiplas Categorias" R$ 10 OFF (minimo R$ 49, limite R$ 10, ate 07/01/2027)
// entrou em ~47 ofertas dos grupos em 25–26/12 e em alertas de preco, ate em
// produto de R$ 15 (o minimo nao veio legivel). Cupom da campanha listada em
// ML_CAMPANHAS_PRIVADAS e descartado na leitura, para ofertas e alertas.
// ML_CUPONS_PRIVADOS (CSV de "tipo:valor", tipo reais|pct; padrao vazio)
// bloqueia tambem por valor, para quando o id nao for conhecido.
const CUPONS_PRIVADOS_ML = String(process.env.ML_CUPONS_PRIVADOS ?? '')
  .split(',').map(s => s.trim().toLowerCase()).filter(Boolean)
  .map(s => { const [tipo, valor] = s.split(':'); return { tipo, valor: Number(String(valor || '').replace(',', '.')) }; })
  .filter(a => (a.tipo === 'reais' || a.tipo === 'pct') && a.valor > 0);
// Pelo id da campanha (o mesmo que a pagina publica). ML_CAMPANHAS_PRIVADAS =
// CSV de ids; padrao: 14284851 (R$ 10 OFF, minimo R$ 49, ate 07/01/2027).
const CAMPANHAS_PRIVADAS_ML = new Set(String(process.env.ML_CAMPANHAS_PRIVADAS ?? '14284851')
  .split(',').map(s => s.trim()).filter(Boolean));

export function cupomPrivadoDaContaMl(c) {
  if (!c) return false;
  if (c.idCampanhaLoja && CAMPANHAS_PRIVADAS_ML.has(String(c.idCampanhaLoja))) return true;
  if (!CUPONS_PRIVADOS_ML.length) return false;
  const tipo = c.tipo === 'pct' ? 'pct' : 'reais';
  const valor = Number(c.valor) || 0;
  return CUPONS_PRIVADOS_ML.some(a => a.tipo === tipo && Math.abs(a.valor - valor) < 0.005);
}

/** Cupons que a pagina do produto anuncia. Lista vazia quando nao ha nenhum. */
export function extrairCupomMl(html) {
  const achados = new Map();
  // 1) Bloco de beneficios (formato novo, com os numeros completos).
  let b = 0;
  while ((b = html.indexOf(MARCA_BENEFICIOS_ML, b)) !== -1) {
    const bruto = fatiarJsonBalanceado(html, b + MARCA_BENEFICIOS_ML.length - 1);
    b += MARCA_BENEFICIOS_ML.length;
    if (!bruto) continue;
    let ben;
    try { ben = JSON.parse(bruto); } catch (e) { continue; }
    for (const c of (Array.isArray(ben?.coupons) ? ben.coupons : [])) {
      const n = normalizarCupomBeneficioMl(c);
      if (!n) continue;
      const k = (n.idCampanhaLoja || '') + '|' + n.tipo + '|' + n.valor;
      if (!achados.has(k)) achados.set(k, n);
    }
  }
  const campanhasVistas = new Set([...achados.values()].map(n => n.idCampanhaLoja).filter(Boolean));
  // 2) Lista antiga ("coupons":{"coupons":[...]}), para pagina no formato velho.
  let i = 0;
  // O estado aparece duas vezes no HTML (SSR + hidratacao); a dedup por
  // campanha+valor resolve sem depender de qual bloco veio primeiro.
  while ((i = html.indexOf(MARCA_CUPONS_ML, i)) !== -1) {
    const bruto = fatiarJsonBalanceado(html, i + MARCA_CUPONS_ML.length - 1);
    i += MARCA_CUPONS_ML.length;
    if (!bruto) continue;
    let lista;
    try { lista = JSON.parse(bruto); } catch (e) { continue; }
    if (!Array.isArray(lista)) continue;
    for (const c of lista) {
      const n = normalizarCupomPagina(c);
      if (!n) continue;
      if (n.idCampanhaLoja && campanhasVistas.has(n.idCampanhaLoja)) continue;   // ja veio pelos beneficios
      const k = (n.idCampanhaLoja || '') + '|' + n.tipo + '|' + n.valor;
      if (!achados.has(k)) achados.set(k, n);
    }
  }
  const lista = [...achados.values()];
  const publicos = lista.filter(c => !cupomPrivadoDaContaMl(c));
  if (publicos.length !== lista.length) console.log('[CUPOM-PAGINA] ML: ' + (lista.length - publicos.length) + ' cupom(ns) privado(s) da conta ignorado(s) na pagina.');
  return publicos;
}

/**
 * Desconto do cupom da pagina, com trava de coerencia.
 *
 * O valor em R$ vem do label ("Você economiza R$ 16,5") e o percentual vem de
 * um campo separado. Quando os dois discordam, o percentual manda: economizar
 * MAIS do que o percentual sobre o preco e impossivel, e publicar isso seria
 * anunciar um preco que o checkout nao entrega. Economizar MENOS e legitimo —
 * e o teto do cupom agindo (cap_amount), entao esse caso passa intacto.
 */
function descontoSeguroMl(c, preco) {
  const tetoPercentual = c.tipo === 'pct' ? (preco * c.valor / 100) : c.valor;
  let bruto = c.descontoMl != null ? Math.min(c.descontoMl, tetoPercentual) : tetoPercentual;
  if (Number(c.teto) > 0) bruto = Math.min(bruto, Number(c.teto));
  return Math.min(Math.round(bruto * 100) / 100, preco || 0);
}

function avisoDeCupomMl(p, desconto, motivo, segmentado) {
  return {
    motivo, segmentado,
    percentual: p.tipo === 'pct' ? p.valor + '%' : 'R$ ' + p.valor,
    desconto, idCampanhaLoja: p.idCampanhaLoja, status: p.status, label: p.label,
  };
}

/**
 * Resolve o cupom da pagina contra a base e devolve o que a mensagem precisa.
 * Nunca inventa desconto: quando o ML nao declara o valor em R$, cai para o
 * calculo pelo percentual sobre o preco lido.
 */
// Cupom da pagina que NAO vale para este preco (19/11/2026): a pagina lista
// tambem o cupom cujo minimo o item nao atinge (marcado NOT_MIN/UNMET pelo ML
// ou com minimo declarado acima do preco). Antes o de maior desconto vencia
// sem olhar isso — o Jogo de Bits DeWalt de R$ 27 saiu com ECONOMIAEMDOBRO
// (15%, minimo R$ 199) quando o checkout so dava os 10% de outro cupom.
// Mesmo filtro que cupomDaPaginaParaCatalogoMl ja aplicava.
function cupomPaginaValeParaPreco(c, preco) {
  if (/NOT_MIN|NOT_REACHED|UNMET|INSUFFICIENT/i.test(String(c?.tipoMl || ''))) return false;
  if (Number(c?.minimo) > 0 && Number(preco) > 0 && Number(preco) < Number(c.minimo)) return false;
  return true;
}

// Registro da base que pode ter o codigo citado na mensagem: vigente e com o
// minimo atingido por este preco. Sem isso o codigo e de outro cupom (ou ja
// acabou) e quem digitar no checkout recebe erro.
function codigoDaBaseServe(reg, preco) {
  if (!reg || !cupomVigente(reg)) return false;
  if (Number(reg.minimo) > 0 && Number(preco) > 0 && Number(preco) < Number(reg.minimo)) return false;
  if (Number(reg.maximo) > 0 && Number(preco) > Number(reg.maximo)) return false;
  return true;
}

// O ML confirmou o desconto neste anuncio, mas nao ha UM codigo da base que
// sirva: a oferta sai com o desconto e a instrucao de resgatar na pagina
// (regra do Davi, 19/11/2026: desconto de resgate no anuncio/carrinho sem
// codigo e legitimo; o que nao pode e citar codigo que nao funciona).
function cupomPaginaSemCodigo(p, desconto, motivo) {
  if (motivo) console.log('[CUPOM-PAGINA] ML campanha ' + (p.idCampanhaLoja || '?') + ' (' +
    (p.tipo === 'pct' ? p.valor + '%' : 'R$ ' + p.valor) + ') sai sem codigo: ' + motivo);
  return {
    cupom: { codigo: null, semCodigo: true, segmentado: false,
             naoResgatado: String(p.status || '').toLowerCase() === 'unredeemed',
             desconto, idCampanhaLoja: p.idCampanhaLoja, daPagina: true,
             ambiguo: false, reg: null, motivoSemCodigo: motivo || null },
    aviso: null,
  };
}

// ── CUPOM CITADO NO POST + CUPOM DECLARADO NO ANUNCIO = CADASTRO NA BASE ────
// 03/12/2026, decisao do Davi: "se citou um cupom que nao esta na base, mas a
// pagina tem esse cupom e deu para identificar o cupom e as premissas, cadastra
// e usa para essa e para as demais ofertas". A pagina do ML nunca mostra o
// codigo, so a regra (%, teto, minimo) e a campanha; o codigo vem do post. So
// cadastra quando a identificacao e inequivoca:
//   - o post cita UM unico codigo, e ele nao esta vigente na base (codigo que o
//     operador desativou nao e ressuscitado);
//   - o anuncio declara UM unico cupom que vale para este preco (relampago, que
//     nao tem codigo, fica de fora), com campanha que o mapa nao conhece e que
//     nao casa com nenhum cupom ja cadastrado;
//   - o preco que o post anuncia fecha com preco da loja - desconto do cupom
//     (3% ou R$ 2 de folga). Sem preco no post, nao cadastra.
// Entra como RESTRITO e com a campanha: so e usado em anuncio que declare a
// mesma campanha ou em post que cite o codigo. Validade padrao de 24 h,
// renovada quando acontecer de novo. CUPOM_PAGINA_NA_BASE=0 desliga.
export function aprenderCupomCitadoMl(cuponsPagina, preco, texto, opcoes = {}) {
  if (String(process.env.CUPOM_PAGINA_NA_BASE ?? '1') === '0') return null;
  preco = Number(preco);
  const post = Number(opcoes.precoDoPost);
  if (!(preco > 0) || !(post > 0)) return null;
  const citados = codigosCitadosNoPost(texto);
  if (citados.length !== 1) return null;
  const codigo = String(citados[0]).toUpperCase();
  const jaTem = cupomPorCodigo('Mercado Livre', codigo);
  // Provisorio (so o codigo, aguardando a regra pela extensao, 20/12/2026) nao
  // conta como cadastrado: a pagina pode completar a regra aqui mesmo.
  if (jaTem && jaTem.provisorio !== true && (cupomVigente(jaTem) || jaTem.ativo === false)) return null;
  const validos = (cuponsPagina || []).filter(c => c && c.tipo && Number(c.valor) > 0
    && !c.relampago && cupomPaginaValeParaPreco(c, preco));
  if (validos.length !== 1) return null;
  const c = validos[0];
  if (!c.idCampanhaLoja || campanhaMlConhecida(c.idCampanhaLoja)) return null;
  if (c.tipo === 'pct' && Number(c.valor) >= 90) return null;
  const casado = casarCupomDaPagina('Mercado Livre', { ...c, precoRef: preco });
  if (casado.reg || casado.ambiguo) return null;        // a base ja explica este cupom
  const desconto = descontoSeguroMl(c, preco);
  if (!(desconto > 0) || desconto >= preco) return null;
  const final = preco - desconto;
  if (Math.abs(post - final) > Math.max(2, final * 0.03)) return null;
  const hoje = new Date().toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' });
  const reg = registrarCupomBase({
    loja: 'Mercado Livre', codigo, tipo: c.tipo === 'pct' ? 'pct' : 'reais', valor: Number(c.valor),
    minimo: Number(c.minimo) > 0 ? Number(c.minimo) : null,
    limite: Number(c.teto) > 0 ? Number(c.teto) : null,
    idCampanhaLoja: String(c.idCampanhaLoja), restrito: true,
    observacao: 'Cadastrado sozinho em ' + hoje + ': citado no post e declarado no anuncio '
      + (opcoes.id || '') + ' (campanha ' + c.idCampanhaLoja + ')',
  });
  if (reg) console.log('[CUPOM-PAGINA] ML ' + codigo + ' cadastrado pela pagina — '
    + (c.tipo === 'pct' ? c.valor + '%' : 'R$ ' + c.valor)
    + (c.minimo ? ', min R$ ' + c.minimo : '') + (c.teto ? ', teto R$ ' + c.teto : '')
    + ', campanha ' + c.idCampanhaLoja + ' (post R$ ' + post + ' x calculado R$ ' + final.toFixed(2) + ')');
  return reg;
}

export function resolverCupomPaginaMl(cupons, preco) {
  if (!cupons?.length) return { cupom: null, aviso: null };
  cupons = cupons.filter(c => cupomPaginaValeParaPreco(c, preco));
  if (!cupons.length) return { cupom: null, aviso: null };
  // Entre varios, o de maior beneficio em reais.
  const melhorPagina = cupons
    .map(c => ({ c, r: descontoSeguroMl(c, preco) }))
    .sort((a, b) => b.r - a.r)[0];
  const p = melhorPagina.c;
  const desconto = melhorPagina.r;
  if (!(desconto > 0)) return { cupom: null, aviso: null };

  // O proprio PDP diz em que estado o cupom esta:
  //   redeemed   / APPLIED_COUPON            -> ja esta na conta, aplica no checkout
  //   unredeemed / INACTIVE_COUPON_NOT_APPLIED -> disponivel, falta clicar em aplicar
  // 'unredeemed' e resposta direta, nao inferencia: o cupom esta ali para
  // qualquer um que abrir o anuncio resgatar com um clique, sem digitar codigo.
  const naoResgatado = String(p.status || '').toLowerCase() === 'unredeemed'
    || /NOT_APPLIED|INACTIVE_COUPON/i.test(String(p.tipoMl || ''));

  // A campanha lida do sync manda sobre o casamento por valor. Sem essa ordem,
  // um cupom segmentado de 25% casaria com QUALQUER cupom de 25% da base e a
  // oferta sairia com um codigo que nao e o do anuncio.
  const conhecida = campanhaMlConhecida(p.idCampanhaLoja);

  // O estado lido no PROPRIO anuncio vence o que o mapa infere. Um cupom com
  // botao "Aplicar" na pagina esta disponivel para quem abriu o anuncio, mesmo
  // que a varredura de cupons tenha marcado a campanha como segmentada — o
  // anuncio e evidencia direta, o mapa e inferencia.
  // Com o mapa sem a campanha (sync pausado por CUPONS_ML_PAUSADO, ou logo
  // apos redeploy), 'sem codigo' era presumido sem olhar a base — e um cupom
  // de codigo vigente (MODASEMPRE, 06/11) saia como "fora da base". Agora a
  // base e consultada antes; sem casamento unico, segue o caminho sem codigo.
  const casadoAntes = (naoResgatado && !conhecida)
    ? casarCupomDaPagina('Mercado Livre', { ...p, precoRef: preco }) : null;
  if (naoResgatado && !conhecida?.codigo && !casadoAntes?.reg) {
    return {
      cupom: { codigo: null, semCodigo: true, segmentado: false, naoResgatado: true,
               desconto, idCampanhaLoja: p.idCampanhaLoja, daPagina: true,
               ambiguo: false, reg: null },
      aviso: null,
    };
  }

  if (conhecida && !conhecida.codigo) {
    // Campanha sem codigo digitavel: o desconto aparece sozinho na pagina para
    // quem for elegivel. Segmentada ou nao, a oferta e divulgada — suprimir o
    // cupom faria quem TEM acesso perder a oferta por causa de quem nao tem.
    // A diferenca fica no texto: campanha segmentada avisa que pode nao valer
    // para todos, para o membro conferir no anuncio antes de contar com o preco.
    return {
      cupom: { codigo: null, semCodigo: true, segmentado: !!conhecida.segmentado,
               desconto, idCampanhaLoja: p.idCampanhaLoja, daPagina: true,
               ambiguo: false, reg: null },
      aviso: null,
    };
  }

  if (conhecida?.codigo) {
    // Campanha conhecida e com codigo: e ESTE codigo, sem inferencia.
    const reg = cupomPorCodigo('Mercado Livre', conhecida.codigo);
    // ...desde que o codigo funcione para este preco e ainda esteja vigente.
    // Aqui a campanha e exata: se o codigo dela nao serve (minimo nao atingido,
    // esgotado, vencido), o desconto tambem nao existe — a oferta sai sem cupom.
    if (reg && !codigoDaBaseServe(reg, preco)) {
      const motivo = conhecida.codigo + (cupomVigente(reg)
        ? ' tem minimo/teto que este preco nao atende' : ' esta inativo ou vencido na base');
      console.log('[CUPOM-PAGINA] ML campanha ' + p.idCampanhaLoja + ' ignorada: ' + motivo);
      return { cupom: null, aviso: avisoDeCupomMl(p, desconto, motivo, false) };
    }
    return {
      cupom: { codigo: conhecida.codigo, desconto, idCampanhaLoja: p.idCampanhaLoja,
               daPagina: true, ambiguo: false, semCodigo: false, reg },
      aviso: null,
    };
  }

  // Campanha desconhecida (o sync ainda nao rodou nesta instancia): cai para o
  // casamento por (tipo, valor) contra a base.
  const casado = casadoAntes || casarCupomDaPagina('Mercado Livre', { ...p, precoRef: preco });
  if (casado.ambiguo) {
    // Antes a mensagem saia com "A ou B ou C" para o membro testar. Regra do
    // Davi (19/11/2026): a oferta leva o cupom que vale, nunca uma lista. Sem
    // um codigo unico, sai o desconto que o anuncio confirma, sem codigo.
    return cupomPaginaSemCodigo(p, desconto, 'varios codigos possiveis (' +
      casado.candidatos.map(r => r.codigo).join(', ') + ')');
  }
  if (casado.reg && !codigoDaBaseServe(casado.reg, preco)) {
    const motivo = casado.reg.codigo + ' nao serve para este preco';
    // Casou pela campanha (exato): o cupom do anuncio e este, e nao vale aqui.
    if (casado.via === 'campanha') {
      console.log('[CUPOM-PAGINA] ML campanha ' + p.idCampanhaLoja + ' ignorada: ' + motivo);
      return { cupom: null, aviso: avisoDeCupomMl(p, desconto, motivo, false) };
    }
    // Casou so pelo percentual: o desconto do anuncio e de outro cupom.
    return cupomPaginaSemCodigo(p, desconto, motivo);
  }
  if (casado.reg) {
    return {
      cupom: { codigo: casado.reg.codigo, desconto, idCampanhaLoja: p.idCampanhaLoja,
               daPagina: true, ambiguo: false, semCodigo: false, reg: casado.reg },
      aviso: null,
    };
  }
  // Campanha que nao aparece em NENHUM dos filtros de cupom da conta. Todo
  // cupom com codigo aplicavel a esta conta passa por /cupons/active, entao uma
  // campanha ausente da varredura inteira nao tem codigo para digitar: e
  // promocao do item ou do vendedor, que aplica sozinha para quem abrir o
  // anuncio. Tratada como aberta.
  //
  // Mapa vazio (decisao do Davi em 06/12/2026): caso MLB44906619 (furadeira
  // Bosch, campanha 13792209, 30% com teto R$ 70) — 48 min depois de um deploy
  // o mapa estava vazio, a oferta saiu pelo preco cheio e foi descartada. Agora,
  // com o mapa vazio e sem casamento na base, a oferta sai com o desconto que o
  // anuncio confirma, como cupom sem codigo (resgate na pagina).
  if (_campanhasMl.size > 0) {
    return {
      cupom: { codigo: null, semCodigo: true, segmentado: false, desconto,
               idCampanhaLoja: p.idCampanhaLoja, daPagina: true, ambiguo: false, reg: null },
      aviso: null,
    };
  }
  return cupomPaginaSemCodigo(p, desconto, 'mapa de campanhas vazio e nenhum codigo da base casa com o anuncio');

}

// ── CUPOM DA PAGINA PARA A MONTAGEM DE LISTA DO CATALOGO (02/11/2026) ──────
// O painel (Catalogo -> montar lista) quer ver, em cada linha de produto do ML,
// o cupom que o proprio anuncio oferece. A pagina vem pelo Chrome do operador
// (paginas-ml.js, fetch sem cookie e sem aba); a resolucao e a mesma das
// ofertas monitoradas. Regra de 27/10: so entra cupom que esta NA PAGINA e
// TAMBEM na base, vigente — nada de o sistema escolher um cupom por conta.
// Devolve sempre um objeto com 'estado':
//   ok             -> { codigo, desconto, preco }
//   sem_cupom      -> a pagina nao oferece cupom (ou so com minimo nao atingido)
//   fora_da_base   -> ha cupom na pagina, mas nao ha codigo vigente na base que case
//   indisponivel   -> extensao offline, fora da janela, teto, bloqueio ou sem resposta
// ── DESCONTO NO PIX DECLARADO NA PAGINA (06/11/2026) ───────────────────────
// O bloco "benefits" traz o preco do anuncio no cartao (discounted_product_price)
// e o desconto do Pix (cupom de source 'pix' + price_decrement). Os avisos de
// preco mostram as duas formas de pagamento: no Pix (o menor) e no cartao.
// Devolve null quando a pagina nao declara Pix.
export function extrairPixMl(html) {
  const txt = String(html || '');
  let b = 0;
  while ((b = txt.indexOf(MARCA_BENEFICIOS_ML, b)) !== -1) {
    const bruto = fatiarJsonBalanceado(txt, b + MARCA_BENEFICIOS_ML.length - 1);
    b += MARCA_BENEFICIOS_ML.length;
    if (!bruto) continue;
    let ben;
    try { ben = JSON.parse(bruto); } catch (e) { continue; }
    const precoCartao = Number(ben?.discounted_product_price?.value) || null;
    const pix = (Array.isArray(ben?.coupons) ? ben.coupons : []).find(x => String(x?.source || '').toLowerCase() === 'pix');
    if (!precoCartao || !pix?.discount) continue;
    const base = Number(pix.base_price?.value) || precoCartao;
    const valor = Number(pix.discount.value) || 0;
    let pct = String(pix.discount.mode || '').toLowerCase() === 'percentage' ? valor : (base > 0 ? valor / base * 100 : 0);
    const m = txt.slice(b, b + 20000).match(/"price_decrement":\{[^}]*"discount_percentage":([\d.]+)/);
    if (m && Number(m[1]) > 0) pct = Number(m[1]);
    pct = Math.round(pct * 100) / 100;
    if (!(pct > 0 && pct < 50)) continue;
    return { pct, precoCartao, precoPix: Math.round(precoCartao * (1 - pct / 100) * 100) / 100 };
  }
  return null;
}

// ── PRECOS DA PROPRIA PAGINA (07/12/2026) ─────────────────────────────────
// Em produto com variacoes o ML passou a publicar JSON-LD "ProductGroup" sem
// "offers" no topo (as ofertas ficam em hasVariant[].offers): o preco vinha
// null e a oferta caia como "sem preco na pagina", com o preco na tela. E
// quando o JSON-LD traz preco, ele e o do Pix (o numero em destaque), enquanto
// o "42% OFF" declarado e sobre o preco em outros meios — a conferencia do
// "De" divergia e o riscado legitimo era rejeitado. Por fim, sem riscado no
// anuncio, as leituras genericas pescavam o "De" do bloco de recomendados.
// Aqui se le o estado da pagina na ordem: bloco "benefits" (cartao, Pix e
// original do proprio anuncio), componente principal de preco (o que a tela
// mostra; ele e a autoridade sobre haver ou nao riscado) e meta itemprop.
// Devolve null se nada for achado. Nunca lanca.
const RE_COMPONENTE_PRECO_ML = /"id":"price","type":"price","state":"[A-Z_]+","price":\{"type":"price","value":([\d.]+)(?:,"original_value":([\d.]+))?/;
const RE_META_PRECO_ML = /<meta[^>]*itemprop=["']price["'][^>]*content=["']([\d.]+)["']/i;
export function precosPaginaMl(html) {
  try {
    const txt = String(html || '');
    if (!txt) return null;
    let cartao = null, final = null, original = null, temPix = false;
    let b = 0;
    while ((b = txt.indexOf(MARCA_BENEFICIOS_ML, b)) !== -1) {
      const bruto = fatiarJsonBalanceado(txt, b + MARCA_BENEFICIOS_ML.length - 1);
      b += MARCA_BENEFICIOS_ML.length;
      if (!bruto) continue;
      let ben;
      try { ben = JSON.parse(bruto); } catch (e) { continue; }
      const v = numeroJson(ben?.discounted_product_price?.value);
      if (!v) continue;
      cartao = v;
      final = numeroJson(ben?.final_price?.value);
      original = numeroJson(ben?.original_price?.value);
      temPix = (Array.isArray(ben?.coupons) ? ben.coupons : [])
        .some(x => String(x?.source || '').toLowerCase() === 'pix');
      break;
    }
    let valorComp = null, originalComp = null, temComponente = false;
    const mc = txt.match(RE_COMPONENTE_PRECO_ML);
    if (mc) {
      temComponente = true;
      valorComp = numeroJson(mc[1]);
      originalComp = numeroJson(mc[2]);
    }
    let meta = null;
    const mm = txt.match(RE_META_PRECO_ML);
    if (mm) meta = numeroJson(mm[1]);

    const preco = cartao ?? valorComp ?? meta;
    if (!preco) return null;
    const fonte = cartao ? 'benefits' : (valorComp ? 'componente' : 'meta');
    const precoPix = (cartao && temPix && final > 0 && final < cartao) ? final : null;
    const pixPct = precoPix ? Math.round((1 - precoPix / preco) * 10000) / 100 : null;
    let precoDe = original ?? originalComp ?? null;
    if (!(precoDe > preco)) precoDe = null;
    return { preco, precoPix, pixPct, precoDestaque: precoPix ?? preco, precoDe, temComponente, fonte };
  } catch (e) {
    return null;
  }
}

export async function cupomDaPaginaParaCatalogoMl(url, precoRef = null, { motivo = 'catalogo', aceitarSemCodigo = false } = {}) {
  if (!url) return { estado: 'indisponivel', motivo: 'produto sem link' };
  let alvo = url;
  try { alvo = await resolverLinkMl(url); } catch (e) { /* segue com a original */ }
  let r = null;
  try { r = await pedirPaginaMl(alvo, { esperaMs: motivo === 'manual' ? 45000 : 30000, motivo }); } catch (e) { r = null; }
  if (!r || !r.html) return { estado: 'indisponivel', motivo: motivoIndisponivelPaginasMl(motivo) || 'pagina nao respondeu a tempo' };
  if (r.bloqueada) return { estado: 'indisponivel', motivo: 'pagina bloqueada' };
  let pix = null;
  try { pix = extrairPixMl(r.html); } catch (e) { pix = null; }
  // Nome do produto lido na pagina (06/11/2026): a API do catalogo nao devolve
  // nome para alguns itens e o alerta de preco ficava com "Produto MLB...", que
  // a montagem do link recusa (pedido 7653: "Disparar agora" dava "a loja nao
  // confirmou o preco"). Vai em toda resposta que leu a pagina.
  let titulo = null, ldPag = null;
  try { ldPag = extrairLdProduto(r.html); } catch (e) { ldPag = null; }
  try { titulo = String(ldPag?.name || metaConteudo(r.html, 'og:title') || '').replace(/\s+/g, ' ').trim().slice(0, 200) || null; } catch (e) { titulo = null; }
  let preco = Number(precoRef) || null;
  if (!preco) {
    try {
      const ld = ldPag;
      const of = ld?.offers ? (Array.isArray(ld.offers) ? ld.offers[0] : ld.offers) : null;
      preco = Number(of?.price ?? of?.lowPrice) || null;
    } catch (e) { /* sem preco */ }
  }
  // Todos os cupons da pagina sao avaliados (06/11/2026, pedido 6281): a pagina
  // mostrava "ITENS PARA CASA" 20% (sem codigo, resgate na pagina) e OFFNOML
  // 15% (com codigo, cinza porque o outro e melhor). Antes o filtro tirava
  // QUALQUER cupom com restricao MIN_PURCHASE (os dois) e a resposta era "sem
  // cupom"; e so o maior era olhado, entao o sem codigo escondia o OFFNOML.
  const todos = extrairCupomMl(r.html);
  if (!todos.length) return { estado: 'sem_cupom', preco, pix, titulo };
  // O bloco de beneficios traz o preco do anuncio sobre o qual o cupom vale; a
  // API pode ter lido outra oferta do catalogo (pedido 8503: API R$ 393,29,
  // anuncio R$ 414 -> R$ 351,90 com o cupom).
  const comBase = todos.find(c => c.precoBase);
  if (comBase) preco = comBase.precoBase;
  if (!preco) return { estado: 'indisponivel', motivo: 'preco nao lido na pagina', titulo };
  // Fica de fora so o cupom que a propria pagina marca como minimo nao
  // atingido (NOT_MIN) ou cujo minimo declarado passa do preco do anuncio.
  const cupons = todos.filter(c => !/NOT_MIN|NOT_REACHED|UNMET|INSUFFICIENT/i.test(String(c.tipoMl || ''))
    && !(Number(c.minimo) > 0 && preco < Number(c.minimo)));
  if (!cupons.length) return { estado: 'sem_cupom', preco, pix, titulo };
  const opcoes = [];
  let foraDaBase = false;
  for (const lido of cupons) {
    let resolvido = null;
    try { resolvido = resolverCupomPaginaMl([lido], preco).cupom; } catch (e) { resolvido = null; }
    const pct = lido.tipo === 'pct' ? lido.valor : null;
    // Cupom sem codigo (campanha de resgate na pagina): so os avisos de preco
    // aceitam, e ele conta para o preco-alvo (decisao do Davi, 06/11/2026).
    // Cupom que nao casou com a base cai aqui tambem: esta na pagina com valor.
    const semCodigo = !resolvido || resolvido.semCodigo || !resolvido.codigo;
    if (semCodigo) {
      if (!aceitarSemCodigo) { foraDaBase = true; continue; }
      let d = descontoSeguroMl(lido, preco);
      if (!(d > 0)) continue;
      opcoes.push({ codigo: null, semCodigo: true, segmentado: !!resolvido?.segmentado,
                    rotulo: rotuloCupomPaginaMl(lido), desconto: Math.round(d * 100) / 100,
                    precoFinal: lido.precoFinal || null, pct, teto: lido.teto || null });
      continue;
    }
    if (resolvido.ambiguo) { foraDaBase = true; continue; }
    const reg = resolvido.reg || cupomPorCodigo('Mercado Livre', resolvido.codigo);
    if (!reg || !cupomVigente(reg)) { foraDaBase = true; continue; }
    if (Number(reg.minimo) > 0 && preco < Number(reg.minimo)) continue;
    // Teto do cupom (06/11/2026): o desconto pelo percentual passava do limite —
    // OFICIAIS0511 (15%, limite R$ 40) deu R$ 66,78 num produto de R$ 459 e o
    // alerta de preco do pedido 5142 marcou "chegou no alvo" com R$ 392,22,
    // quando a montagem do link (checkout) dava R$ 419. Vale o menor entre o
    // calculado e o teto (do anuncio; sem ele, o limite cadastrado na base).
    // O teto declarado no anuncio e evidencia direta e vence o da base (no mesmo
    // caso, o anuncio dizia teto de R$ 200); o limite da base so vale sem ele.
    let desconto = Number(resolvido.desconto) || 0;
    const tetoValido = Number(lido.teto) > 0 ? Number(lido.teto) : Number(reg.limite);
    if (tetoValido > 0) desconto = Math.min(desconto, tetoValido);
    desconto = Math.round(desconto * 100) / 100;
    if (!(desconto > 0)) continue;
    opcoes.push({ codigo: reg.codigo || resolvido.codigo, semCodigo: false, desconto,
                  precoFinal: lido.precoFinal || null, pct, teto: lido.teto || null });
  }
  if (!opcoes.length) return { estado: foraDaBase ? 'fora_da_base' : 'sem_cupom', preco, pix, titulo };
  // O de maior desconto vale; o melhor COM codigo vai junto como alternativa
  // (o sem codigo pode ser direcionado e nao aparecer para todos).
  opcoes.sort((x, y) => y.desconto - x.desconto);
  const melhor = opcoes[0];
  const alt = melhor.semCodigo ? opcoes.find(o => o.codigo) : null;
  return { estado: 'ok', ...melhor, preco, pix, titulo,
           alternativa: alt ? { codigo: alt.codigo, desconto: alt.desconto, pct: alt.pct, teto: alt.teto } : null,
           semCodigoNaPagina: !aceitarSemCodigo && foraDaBase };
}

// Nome curto do cupom sem codigo para a mensagem: "20% OFF" / "R$ 30 OFF".
function rotuloCupomPaginaMl(c) {
  const v = Number(c?.valor) || 0;
  const base = c?.tipo === 'pct' ? (Math.round(v * 100) / 100) + '% OFF' : 'R$ ' + String(Math.round(v * 100) / 100).replace('.', ',') + ' OFF';
  return c?.relampago ? base + ' relâmpago' : base;
}

// ── DIAGNOSTICO: campaign_id na pagina de cupons da conta ──────────────────
// Se a pagina /cupons/active publicar o campaign_id ao lado do codigo, o
// vinculo campanha -> codigo deixa de ser aprendido por (tipo, valor) e passa a
// ser exato desde o cadastro, matando a ambiguidade de dois cupons de mesmo
// percentual. Vale checar antes de aceitar o casamento por valor como teto.
export async function dumpCampanhasCupomMl() {
  const cookie = cookieAff();
  if (!cookie) throw new Error('ML_AFF_TOKEN nao configurado');
  const res = await fetch(URL_CUPONS_ML, {
    headers: {
      'Cookie': cookie,
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36',
      'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'pt-BR,pt;q=0.9',
    },
    redirect: 'follow',
    signal: AbortSignal.timeout(25000),
  });
  const html = await res.text();
  const chaves = [...new Set(
    [...html.matchAll(/"([A-Za-z0-9_]*(?:campaign|campanha)[A-Za-z0-9_]*)"\s*:/gi)].map(m => m[1])
  )].slice(0, 60);
  return {
    httpStatus: res.status,
    bloqueado: /suspicious-traffic|captcha/i.test(html),
    tamanhoHtml: html.length,
    chavesComCampanha: chaves,
    ocorrencias: janelasDeTexto(html, /"[A-Za-z0-9_]*campaign[A-Za-z0-9_]*"\s*:/i, 300, 25),
  };
}

// ── CUPONS DA CONTA PELO BLOCO DE TRACKING ────────────────────────────────
// A pagina /cupons/active monta os cards para exibicao, mas tambem embute um
// payload de analytics em tracking.view.eventData.coupons_list — e esse payload
// e um contrato bem melhor do que os cards: traz o codigo, o campaign_id, o
// minimo, o teto do desconto, o tipo e a expiracao real, tudo tipado.
//
// O campaign_id e a peca que faltava: e a MESMA chave que a pagina do produto
// publica. Com ela, casar o cupom do anuncio com a base deixa de ser inferencia
// por percentual — o que importa porque hoje ha tres cupons de 25% ativos
// (COMPRINHASPRACASA, OFFMELI e MAISCUPONS) e o casamento por valor empataria
// entre os tres.

const MARCA_TRACKING_CUPONS = '"coupons_list":[';

// Codigo digitavel de cupom do ML: alfanumerico, curto, sem separadores
// (OFFMELI, HORADOCUPOM, COMPRINHASPRACASA). As paginas de FILTRO devolvem em
// 'code' um token opaco de resgate — base64 de ~88 chars com '_', '-' e '=' —
// que NAO e digitavel e nao pode ser anunciado como cupom. Sem esta checagem a
// mensagem sairia com o token inteiro no lugar do codigo.
const REGEX_CODIGO_CUPOM_ML = /^[A-Z0-9]{3,25}$/i;

function codigoCupomValidoMl(codigo) {
  const c = String(codigo || '').trim();
  return REGEX_CODIGO_CUPOM_ML.test(c) ? c.toUpperCase() : null;
}

// Teto por lista: campanha de categoria pode trazer centenas de ids, e o mapa
// de campanhas vive em memoria e sai inteiro em /ml/campanhas. 200 e folgado
// para ver o formato e decidir o cruzamento sem inchar a resposta.
const MAX_IDS_ELEGIVEIS = 200;
function idsElegiveis(lista) {
  if (!Array.isArray(lista)) return [];
  return lista.slice(0, MAX_IDS_ELEGIVEIS)
    .map(x => (x && typeof x === 'object') ? (x.id ?? x.value ?? x.category_id ?? null) : x)
    .filter(x => x !== null && x !== undefined)
    .map(x => String(x));
}

// Campanhas do ML conhecidas, indexadas pelo id que a pagina do produto publica.
// Alimentado pela leitura de "Meus cupons" da extensao (a cada 2 h) e pelo
// sync. A pagina do produto diz QUE ha cupom; so a pagina de cupons diz se ele
// tem codigo e se e segmentado.
// Desde 06/12/2026 o mapa e persistido em sessao/ml_campanhas.json (so volume,
// fora do sync) a cada leitura e restaurado no boot (validade 7 dias), entao um
// deploy nao o zera mais. Com o mapa vazio mesmo assim, resolverCupomPaginaMl
// trata a campanha sem casamento na base como cupom sem codigo.
const _campanhasMl = new Map();
const CAMPANHAS_ML_PATH = SESSAO_DIR + '/ml_campanhas.json';
const CAMPANHAS_ML_VALIDADE_MS = 7 * 24 * 3600e3;

function salvarCampanhasMl() {
  if (_campanhasMl.size === 0) return;
  try {
    const tmp = CAMPANHAS_ML_PATH + '.tmp';
    writeFileSync(tmp, JSON.stringify({ salvoEm: new Date().toISOString(),
                                        campanhas: [..._campanhasMl.values()] }));
    renameSync(tmp, CAMPANHAS_ML_PATH);
  } catch (e) {
    console.warn('[CUPONS-ML] Falha ao gravar o mapa de campanhas: ' + e.message);
  }
}

// Restaura o mapa no boot. Erro aqui nunca derruba o servidor.
(function carregarCampanhasMl() {
  try {
    if (!existsSync(CAMPANHAS_ML_PATH)) return;
    const dados = JSON.parse(readFileSync(CAMPANHAS_ML_PATH, 'utf-8'));
    const salvoEm = dados?.salvoEm || null;
    const ts = salvoEm ? Date.parse(salvoEm) : NaN;
    if (!Number.isFinite(ts) || Date.now() - ts > CAMPANHAS_ML_VALIDADE_MS) {
      console.log('[CUPONS-ML] Mapa de campanhas do disco ignorado: gravado em ' +
                  (salvoEm || '?') + ', mais de 7 dias');
      return;
    }
    let n = 0;
    for (const c of (Array.isArray(dados.campanhas) ? dados.campanhas : [])) {
      if (!c?.idCampanhaLoja) continue;
      _campanhasMl.set(String(c.idCampanhaLoja), c);
      n++;
    }
    console.log('[CUPONS-ML] Mapa de campanhas restaurado do disco: ' + n +
                ' campanha(s) (gravado em ' + salvoEm + ')');
  } catch (e) {
    console.warn('[CUPONS-ML] Falha ao restaurar o mapa de campanhas: ' + e.message);
  }
})();

export function campanhaMlConhecida(id) {
  return id ? (_campanhasMl.get(String(id)) || null) : null;
}

// ── MAPA DE CAMPANHAS PELA LEITURA DA EXTENSAO (06/11/2026) ────────────────
// Com CUPONS_ML_PAUSADO o sync pelo Railway nao roda e o mapa ficava vazio para
// sempre: o anuncio dizia a campanha do cupom e ninguem sabia o codigo dela.
// A extensao ja abre as mesmas paginas de "Meus cupons" a cada 2 h e manda o
// HTML — que traz o mesmo payload de tracking (campaign_id + code + regras).
// Mesmas regras do registrarNoMapa do sync. Devolve os cupons lidos do tracking.
export function alimentarCampanhasMlDeHtml(html, { ehAtivos = false } = {}) {
  let lidos = [];
  try { lidos = extrairCuponsTrackingMl(String(html || '')); } catch (e) { return []; }
  for (const c of lidos) {
    if (!c?.idCampanhaLoja) continue;
    const anterior = _campanhasMl.get(c.idCampanhaLoja);
    if (anterior && anterior.codigo && !c.codigo) continue;
    _campanhasMl.set(c.idCampanhaLoja, {
      ...(anterior || {}),
      idCampanhaLoja: c.idCampanhaLoja, codigo: c.codigo, titulo: c.titulo,
      tipo: c.tipo, valor: c.valor, minimo: c.minimo, limite: c.limite,
      segmentado: ehAtivos ? (c.segmentacao?.collectors || 0) > 0 : (anterior?.segmentado || false),
      segmentacaoConfirmada: !!ehAtivos || !!anterior?.segmentacaoConfirmada,
      ativoNoMl: c.ativoNoMl,
    });
  }
  if (lidos.some(c => c?.idCampanhaLoja)) salvarCampanhasMl();
  return lidos;
}
/** Lista o mapa de campanhas, para conferir de fora o que o sync aprendeu. */
export function listarCampanhasMl() {
  return [..._campanhasMl.values()].sort((a, b) =>
    (a.codigo || 'zzz').localeCompare(b.codigo || 'zzz', 'pt-BR'));
}
export function estadoCampanhasMl() {
  return { total: _campanhasMl.size,
           semCodigo: [..._campanhasMl.values()].filter(c => !c.codigo).length,
           segmentadas: [..._campanhasMl.values()].filter(c => c.segmentado).length };
}

/** Cupons da conta, a partir do payload de tracking da pagina de cupons. */
export function extrairCuponsTrackingMl(html) {
  const porCampanha = new Map();
  let i = 0;
  while ((i = html.indexOf(MARCA_TRACKING_CUPONS, i)) !== -1) {
    const bruto = fatiarJsonBalanceado(html, i + MARCA_TRACKING_CUPONS.length - 1);
    i += MARCA_TRACKING_CUPONS.length;
    if (!bruto) continue;
    let lista;
    try { lista = JSON.parse(bruto); } catch (e) { continue; }
    if (!Array.isArray(lista)) continue;
    for (const c of lista) {
      if (!c?.campaign_id) continue;
      const pct = String(c.discount_type || '').toUpperCase() === 'PERCENT';
      const valor = Number(c.discount_value) || 0;
      if (!valor) continue;
      porCampanha.set(String(c.campaign_id), {
        idCampanhaLoja: String(c.campaign_id),
        codigo: codigoCupomValidoMl(c.code),
        titulo: c.title || null,
        tipo: pct ? 'pct' : 'reais',
        valor,
        minimo: Number(c.min_amount) || null,
        // cap_amount e teto do DESCONTO, nao do produto — vai para 'limite'.
        // Em cupom de valor fixo o teto e o proprio valor, entao nao se aplica.
        limite: pct ? (Number(c.cap_amount) || null) : null,
        validadeAte: c.expiration_date || null,
        ativoNoMl: String(c.status_id || '').toUpperCase() === 'ACTIVE',
        // Cupom sem codigo so pode ser anunciado se for campanha ABERTA. Se o
        // ML segmentou por comprador, o membro nao vai ver o mesmo desconto e a
        // oferta viraria reclamacao. 'collectors' e a pista de segmentacao.
        segmentacao: {
          collectors: c.segmentations?.collectors?.length || 0,
          categorias: c.segmentations?.categories?.length || 0,
          containers: c.segmentations?.containers?.length || 0,
          itens: c.item_ids?.length || 0,
        },
        // As LISTAS, nao so o tamanho delas. Ate aqui o sync contava e jogava
        // fora — e e exatamente esse conteudo que responde "este cupom vale
        // para este produto?", pergunta que a pagina do anuncio respondia antes
        // do bloqueio. Categoria e item vem da API oficial sem custo nenhum,
        // entao o cruzamento nao depende de ler pagina. Fase de medicao: aqui
        // so guardamos o formato real, sem aplicar desconto por conta disso.
        elegibilidade: {
          categorias: idsElegiveis(c.segmentations?.categories),
          itens: idsElegiveis(c.item_ids),
          containers: idsElegiveis(c.segmentations?.containers),
          chaves: Object.keys(c.segmentations || {}).slice(0, 20),
        },
        criadoPor: c.created_by || null,
      });
    }
  }
  return [...porCampanha.values()];
}

/** Desfaz o escape JSON de um valor recortado do HTML ("\u002F" -> "/"). */
function textoJson(bruto) {
  try { return JSON.parse('"' + String(bruto ?? '') + '"'); }
  catch (e) { return String(bruto ?? '').replace(/\\u002F/gi, '/'); }
}

/**
 * Cupons como o CARD da pagina exibe. E a unica fonte do link "Conferir", que
 * leva a listagem dos produtos participantes — a resposta para "quais produtos
 * aceitam este cupom?", que ate aqui so existia abrindo o ML na mao.
 *
 * Por que nao reconstruir a URL a partir do tracking: 'segmentations.container'
 * traz os dois numeros que a URL usa, mas so 9 dos 36 cupons com codigo o
 * publicam. Para o resto a reconstrucao daria link errado ou nenhum, enquanto o
 * card tem o link pronto para todos.
 *
 * Formato observado, nesta ordem dentro de cada card:
 *   "action":{"text":"Conferir","type":"link","value":"https:\u002F\u002Flista..."},
 *   "code":"COMPRAFACIL","inputCode":"COMPRAFACIL",
 *   "items":[{"imageUrl":"...","altText":"4 Travesseiros Antialergico..."}]
 *
 * 'items' e amostra (o ML mostra 4), nao a lista inteira — mas sao produtos
 * reais que aceitam o cupom, o que ja serve de prova e de ponto de partida.
 */
export function extrairCuponsCardMl(html) {
  const texto = String(html || '');
  const porCodigo = new Map();
  const reAcao = /"type"\s*:\s*"link"\s*,\s*"value"\s*:\s*"([^"]+)"/g;
  let m;
  while ((m = reAcao.exec(texto)) !== null) {
    const link = textoJson(m[1]);
    // Acao que nao aponta para o ML (modal, ajuda) nao responde nada sobre
    // produto e nao pode virar botao "Ver produtos" no painel.
    if (!/^https?:\/\/[^/]*mercadolivre\.com/i.test(link)) continue;

    // O codigo vem DEPOIS da acao, no mesmo card. Janela curta de proposito: o
    // card seguinte comeca bem mais adiante, e invadi-lo casaria o link de um
    // cupom com o codigo de outro.
    const janela = texto.slice(m.index, m.index + 800);
    const posRel = janela.indexOf('"inputCode"');
    if (posRel === -1) continue;
    const mCod = janela.slice(posRel).match(/"inputCode"\s*:\s*"([A-Za-z0-9]{3,25})"/);
    if (!mCod) continue;
    const codigo = mCod[1].toUpperCase();
    // O estado sai duas vezes no HTML (SSR + hidratacao); fica a primeira.
    if (porCodigo.has(codigo)) continue;

    // Amostra de itens: do codigo ate o proximo card. Sem esse limite a leitura
    // atravessaria para o card seguinte quando um cupom vem sem itens.
    const posCodigo = m.index + posRel;
    const prox = texto.indexOf('"inputCode"', posCodigo + 11);
    const trecho = texto.slice(posCodigo, prox === -1 ? posCodigo + 4000 : prox);
    const itens = [];
    const reItem = /"imageUrl"\s*:\s*"([^"]*)"\s*,\s*"altText"\s*:\s*"([^"]*)"/g;
    let mi;
    while ((mi = reItem.exec(trecho)) !== null && itens.length < 8) {
      const nome = textoJson(mi[2]).trim();
      if (nome) itens.push({ nome, imagem: textoJson(mi[1]) || null });
    }

    porCodigo.set(codigo, { codigo, linkProdutos: link, itensAmostra: itens });
  }
  return [...porCodigo.values()];
}

/**
 * Le os cupons da conta e grava na base com codigo, idCampanhaLoja e regras reais.
 * Cupom sem codigo digitavel (o ML tem campanhas que aplicam sozinhas) nao entra
 * na base: sem codigo nao ha o que passar ao membro. Ele volta em 'semCodigo'
 * para o operador decidir o que fazer.
 */
export async function sincronizarCuponsContaMl() {
  if (CUPONS_ML_PAUSADO) throw new Error(ERRO_CUPONS_PAUSADO);
  const cookie = cookieAff();
  if (!cookie) throw new Error('ML_AFF_TOKEN nao configurado');

  const buscar = async (url) => {
    const res = await fetch(url, {
      headers: {
        'Cookie': cookie,
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36',
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'pt-BR,pt;q=0.9',
      },
      redirect: 'follow',
      signal: AbortSignal.timeout(25000),
    });
    const html = await res.text();
    if (htmlLogadoBloqueado(html)) {
      registrarAntibotLogadoMl(url);
      throw new Error('pagina de cupons bloqueada (antibot)');
    }
    registrarLogadaOkMl();
    return html;
  };

  // Duas varreduras com papeis diferentes:
  //   /active — SEUS cupons. Vai para a base, porque e de la que sai o codigo
  //             que o membro digita.
  //   filtros — catalogo mais amplo do ML. NAO vai para a base (encheria de
  //             cupom que nao e seu), mas alimenta o mapa de campanhas: e como
  //             descobrimos se a campanha que o anuncio cita tem codigo ou e
  //             segmentada. O PDP continua sendo o filtro de elegibilidade —
  //             ele so mostra cupom que se aplica a esta conta.
  _campanhasMl.clear();
  const gravados = [], semCodigo = [], inativos = [], fontes = [];

  const registrarNoMapa = (c, ehAtivos, card) => {
    const anterior = _campanhasMl.get(c.idCampanhaLoja);
    // Um mesmo cupom pode aparecer em varios filtros; fica a versao com codigo.
    if (anterior && anterior.codigo && !c.codigo) return;
    // 'collectors' so significa segmentacao por comprador em /cupons/active, que
    // lista OS SEUS cupons. Nas paginas de filtro o mesmo campo vem preenchido
    // para quase tudo (48 de 70 campanhas) e marcava como segmentada campanha
    // aberta — verificado num cupom que o modal do anuncio oferece a qualquer um.
    // Fora de /active a segmentacao fica indefinida, e indefinido nao e "sim".
    const segmentado = ehAtivos ? (c.segmentacao?.collectors || 0) > 0
                                : (anterior?.segmentado || false);
    _campanhasMl.set(c.idCampanhaLoja, {
      idCampanhaLoja: c.idCampanhaLoja, codigo: c.codigo, titulo: c.titulo,
      tipo: c.tipo, valor: c.valor, minimo: c.minimo, limite: c.limite,
      segmentado, segmentacaoConfirmada: !!ehAtivos || !!anterior?.segmentacaoConfirmada,
      ativoNoMl: c.ativoNoMl,
      // Listas de elegibilidade (medicao): a versao com conteudo prevalece,
      // porque os filtros costumam vir com o campo vazio.
      elegibilidade: (c.elegibilidade?.categorias?.length || c.elegibilidade?.itens?.length)
        ? c.elegibilidade : (anterior?.elegibilidade || c.elegibilidade),
      // Link oficial dos produtos participantes e a amostra que o card exibe.
      // Vem do CARD, nao do tracking, e so a pagina /active traz os SEUS cupons
      // com card completo — por isso a versao com link prevalece sobre a sem.
      linkProdutos: card?.linkProdutos || anterior?.linkProdutos || null,
      itensAmostra: (card?.itensAmostra?.length ? card.itensAmostra
                                                : anterior?.itensAmostra) || [],
    });
  };

  for (const url of FILTROS_CUPONS_ML) {
    const ehAtivos = url.endsWith('/cupons/active');
    try {
      const html = await buscar(url);
      const lidos = extrairCuponsTrackingMl(html);
      // O tracking traz as regras; o card traz o link "Conferir" e a amostra de
      // itens. Sao dois blocos diferentes do mesmo HTML — casam pelo codigo.
      const cards = new Map(extrairCuponsCardMl(html).map(x => [x.codigo, x]));
      for (const c of lidos) {
        registrarNoMapa(c, ehAtivos, c.codigo ? cards.get(c.codigo) : null);
        if (!ehAtivos) continue;            // filtros so alimentam o mapa
        if (!c.ativoNoMl) { inativos.push(c.idCampanhaLoja); continue; }
        if (!c.codigo)    { semCodigo.push({ idCampanhaLoja: c.idCampanhaLoja, titulo: c.titulo,
                                             tipo: c.tipo, valor: c.valor, minimo: c.minimo,
                                             limite: c.limite, validadeAte: c.validadeAte,
                                             segmentacao: c.segmentacao, criadoPor: c.criadoPor }); continue; }
        const reg = registrarCupomBase({
          loja: 'Mercado Livre', codigo: c.codigo, tipo: c.tipo, valor: c.valor,
          minimo: c.minimo, limite: c.limite, maximo: null,
          validadeAte: c.validadeAte, idCampanhaLoja: c.idCampanhaLoja,
        });
        if (reg) gravados.push({ codigo: reg.codigo, idCampanhaLoja: reg.idCampanhaLoja,
                                 tipo: reg.tipo, valor: reg.valor, minimo: reg.minimo,
                                 limite: reg.limite, validadeAte: reg.validadeAte });
      }
      fontes.push({ url, lidos: lidos.length, cards: cards.size });
    } catch (e) { fontes.push({ url, erro: e.message }); }
    await new Promise(r => setTimeout(r, 600));
  }

  console.log('[CUPONS-ML] ' + gravados.length + ' gravados, ' + semCodigo.length +
              ' sem codigo, ' + inativos.length + ' inativos, ' +
              _campanhasMl.size + ' campanhas no mapa');
  salvarCampanhasMl();
  return { gravados, semCodigo, inativos, fontes, campanhas: estadoCampanhasMl() };
}
