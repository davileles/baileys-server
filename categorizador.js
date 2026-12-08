// ═══════════════════════════════════════════════════════════════════════════
// categorizador.js — Classificacao de categoria do produto para o radar TSP
//
// Por que existe: grupos de nicho (bebidas, eletronicos, ...) so fazem sentido
// se o pipeline souber, na hora da captura, em que prateleira o produto cai.
// A classificacao entra no objeto `oferta` e passa a valer para o roteamento
// de destinos, para a vitrine publica e para relatorio.
//
// Cascata (do mais confiavel para o menos):
//   1. Breadcrumb da Amazon em cache (asin -> trilha de categoria)  conf 0.95
//   2. Palavras-chave no titulo do produto                          conf 0.85
//   3. Indefinido (categoria null) — nunca chuta
//
// O caminho critico NAO faz rede: buscar a pagina da Amazon no meio do envio
// custaria segundos e convida bloqueio. O enriquecimento do cache roda em
// background (enriquecerAmazon) e beneficia as proximas capturas do mesmo ASIN.
//
// Taxonomia editavel em tsp/categorias.json (cdv-tsp-dados) — mexer nela nao
// exige deploy, so /sync/pull.
// ═══════════════════════════════════════════════════════════════════════════

import { readFileSync, writeFileSync, existsSync } from 'fs';
import { agendarPush } from './sync-github.js';

const SESSAO_DIR   = './sessao';
const ARQ_TAXO     = SESSAO_DIR + '/categorias.json';
const ARQ_CACHE    = SESSAO_DIR + '/categorias_cache.json';

// Teto de leituras de pagina por rodada de enriquecimento. A pagina da Amazon
// e lida so para descobrir a trilha; nao ha pressa nenhuma nisso.
const ENRIQ_MAX_FILA   = 200;
const ENRIQ_PAUSA_MS   = 4000;

const TAXO_PADRAO = { versao: 0, limiarConfianca: 0.7, espelhoOperador: [], categorias: {} };

let _taxo  = { ...TAXO_PADRAO };
let _cache = {};                 // asin -> { categoria, caminho, fonte, visto }
let _filaEnriq = [];
let _enriqRodando = false;

// ── Normalizacao ─────────────────────────────────────────────────────────────
// Sem acento, minusculo, pontuacao virando espaco. O titulo de marketplace vem
// com virgula, hifen e caixa alta em qualquer combinacao.
function norm(s) {
  return String(s || '')
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

// Plural do portugues, versao pobre de proposito: so o suficiente para que
// "Fraldas" case com a keyword "fralda". Aplicada nos DOIS lados da comparacao,
// entao um erro de reducao (tenis -> tenil) so e inofensivo quando singular e
// plural caem na MESMA forma. Cortar "-es" de qualquer palavra quebrava isso:
// "sabonetes" virava "sabonet" e o bloqueio "sabonete" nao casava (sabonete de
// vinho da Phebo foi parar no grupo de Bebidas); "cafes" virava "caf" e nao
// casava com "cafe". Agora "-es" so sai depois de r/s/z (flores, luzes), e o
// singular terminado em re/se/ze perde o "e" para encontrar o plural no meio
// do caminho (torre/torres -> torr).
function desplural(p) {
  if (p.length <= 3) return p;
  if (p.endsWith('oes') || p.endsWith('aes')) return p.slice(0, -3) + 'ao';
  if (p.endsWith('ns')) return p.slice(0, -2) + 'm';
  if (p.endsWith('is') && p.length > 4) return p.slice(0, -2) + 'l';
  if (/[rsz]es$/.test(p) && p.length > 4) return p.slice(0, -2);
  if (p.endsWith('s')) return p.slice(0, -1);
  if (/[rsz]e$/.test(p) && p.length > 4) return p.slice(0, -1);
  return p;
}

// Normalizacao + reducao de plural palavra a palavra.
function normSing(s) {
  return norm(s).split(' ').filter(Boolean).map(desplural).join(' ');
}

// Casamento por palavra inteira: sem isto "gin" acha "original" e "engine",
// e o grupo de bebidas recebe cabo HDMI. O texto ja chega despluralizado por
// normSing; o termo passa pela mesma reducao aqui.
function contemTermo(textoNorm, termo) {
  const t = normSing(termo);
  if (!t) return false;
  return (' ' + textoNorm + ' ').includes(' ' + t + ' ');
}

// Palavra do ultimo nivel da trilha que aparece numa linha de texto. Serve de
// prova de que a linha nomeia ESTE produto quando a taxonomia ainda nao tem
// palavra-chave para a prateleira: "Sofa Cama Elo 1,90m" cita "Sofas", ultimo
// nivel de "Casa, Moveis e Decoracao > ... > Sofas" (11/11/2026, dois sofas da
// Cama Inbox descartados por falta de nome). Palavras genericas de prateleira
// (acessorios, outros, kit) nao contam: provariam qualquer linha.
const _GENERICAS_TRILHA = new Set(['outro','outra','acessorio','kit','peca','parte','geral',
  'diverso','item','produto','conjunto','linha','tipo','para','com','sem','como','mais',
  'casa','moveis','movel','decoracao','refil','reposicao']);
export function palavraDaTrilhaNoTexto(linha, trilha) {
  const segs = String(trilha || '').split('>').map(s => s.trim()).filter(Boolean);
  if (!segs.length) return null;
  const t = normSing(linha);
  if (!t) return null;
  const palavras = normSing(segs[segs.length - 1]).split(' ')
    .filter(w => w.length >= 4 && !_GENERICAS_TRILHA.has(w));
  return palavras.find(w => contemTermo(t, w)) || null;
}

// ── Carga / persistencia ─────────────────────────────────────────────────────
export function carregarCategorias() {
  try {
    if (existsSync(ARQ_TAXO)) {
      const lido = JSON.parse(readFileSync(ARQ_TAXO, 'utf-8'));
      _taxo = { ...TAXO_PADRAO, ...lido };
      console.log('[CAT] Taxonomia carregada — ' + Object.keys(_taxo.categorias).length + ' categoria(s).');
    } else {
      console.log('[CAT] Sem tsp/categorias.json em disco — classificacao desligada ate o proximo /sync/pull.');
    }
  } catch (e) {
    console.log('[CAT] Erro ao carregar taxonomia:', e.message);
  }
  try {
    if (existsSync(ARQ_CACHE)) {
      _cache = JSON.parse(readFileSync(ARQ_CACHE, 'utf-8')) || {};
      console.log('[CAT] Cache de trilhas — ' + Object.keys(_cache).length + ' ASIN.');
    }
  } catch (e) {
    console.log('[CAT] Erro ao carregar cache:', e.message);
    _cache = {};
  }
  return _taxo;
}

export function categoriasConfig() { return _taxo; }

export function salvarCategorias(novo = {}) {
  _taxo = { ..._taxo, ...novo, atualizadoEm: new Date().toISOString() };
  try {
    writeFileSync(ARQ_TAXO, JSON.stringify(_taxo, null, 2), 'utf-8');
    agendarPush('categorias.json');
  } catch (e) {
    console.log('[CAT] Erro ao salvar taxonomia:', e.message);
  }
  return _taxo;
}

function salvarCache() {
  try {
    // Teto de guarda: o cache e conveniencia, nao ledger. Mantem os mais
    // recentes e descarta o resto — reler uma pagina custa menos que carregar
    // um arquivo gigante em todo boot.
    const chaves = Object.keys(_cache);
    if (chaves.length > 5000) {
      const ordenadas = chaves.sort((a, b) => String(_cache[b].visto || '').localeCompare(String(_cache[a].visto || '')));
      const podado = {};
      for (const k of ordenadas.slice(0, 4000)) podado[k] = _cache[k];
      _cache = podado;
    }
    writeFileSync(ARQ_CACHE, JSON.stringify(_cache), 'utf-8');
    agendarPush('categorias_cache.json');
  } catch (e) {
    console.log('[CAT] Erro ao salvar cache:', e.message);
  }
}

// Semeia o cache com um mapa externo (asin -> { categoria, caminho }).
// Serve para aproveitar tsp/categorias-amazon.json, que o relatorio de
// desempenho ja alimenta por outro caminho.
export function semearCacheTrilhas(mapa = {}) {
  let novos = 0;
  for (const [asin, v] of Object.entries(mapa)) {
    if (!asin || _cache[asin]) continue;
    _cache[asin] = { categoria: v.categoria || '', caminho: v.caminho || v.categoria || '',
                     fonte: v.fonte || 'externo', visto: v.visto || new Date().toISOString().slice(0, 10) };
    novos++;
  }
  if (novos) { salvarCache(); console.log('[CAT] ' + novos + ' trilha(s) semeada(s) no cache.'); }
  return novos;
}

// ── Classificacao por trilha (breadcrumb) ────────────────────────────────────
// A trilha e comparada segmento a segmento, nunca por substring solta: o
// caminho "Cozinha > Organizacao > Garrafas Termicas > Recipientes Termicos
// para Bebidas" contem a palavra "Bebidas" e e uma caneca.
// Desde a taxonomia v26 (07/12/2026, decisao do Davi) copo e garrafa termica
// CONTAM como Bebidas: esse caminho entra pelo segmento exato "Recipientes
// Termicos para Bebidas" em segmentosAmazon, nao pela palavra solta. Caneca,
// taca e xicara seguem fora (bloqueio no titulo e segmento "Canecas e Copos").
function porTrilha(caminho) {
  if (!caminho) return null;
  const segmentos = String(caminho).split('>').map(s => normSing(s)).filter(Boolean);
  if (!segmentos.length) return null;

  // Prioridade tambem vale aqui: "Alimentos e Bebidas > Bebes > Formulas" casa
  // com duas prateleiras, e quem decide e a taxonomia — nao a ordem em que as
  // categorias aparecem no JSON, que era o criterio anterior por acidente.
  let melhor = null;
  for (const [id, def] of Object.entries(_taxo.categorias || {})) {
    const bloqueios = (def.segmentosBloqueio || []).map(normSing);
    if (segmentos.some(s => bloqueios.includes(s))) continue;
    const alvos = (def.segmentosAmazon || []).map(normSing);
    if (!alvos.length) continue;
    const bateu = segmentos.find(s => alvos.includes(s));
    if (!bateu) continue;
    const prio = Number(def.prioridade) || 0;
    // Segmento mais profundo e mais especifico: "Cervejas" diz mais que
    // "Alimentos e Bebidas", e vence quando as prioridades empatam.
    const prof = segmentos.indexOf(bateu);
    if (!melhor || prio > melhor._p || (prio === melhor._p && prof > melhor._d)) {
      melhor = { categoria: id, confianca: 0.95, sinal: 'trilha:' + bateu, _p: prio, _d: prof };
    }
  }
  if (melhor) { delete melhor._p; delete melhor._d; }
  return melhor;
}

// ── Classificacao por titulo ─────────────────────────────────────────────────
// Bloqueio vence positiva: "Taca de Vinho Cristal" tem "vinho" e nao e bebida.
// Quando isso acontece a categoria fica indefinida de proposito — ir para a
// fila de aprovacao e o comportamento certo, chutar nao e.
// Termo que so casou por estar DENTRO de um termo maior de outra prateleira
// nao conta (22/11/2026): "Bolsa de Ferramentas Tramontina" casava "bolsa"
// (Moda) e "bolsa de ferramentas" (Ferramentas) e a Moda vencia no empate. O
// termo mais longo descreve o produto; o curto e so parte dele.
function _absorvido(termo, termosDosOutros) {
  const a = normSing(termo);
  return termosDosOutros.some(b => {
    const nb = normSing(b);
    return nb.length > a.length && (' ' + nb + ' ').includes(' ' + a + ' ');
  });
}

// Palavra que, sozinha no titulo, ja diz a prateleira (22/11/2026, regra do
// Davi: "se o titulo cita ferramenta, ja e Ferramentas"). Vence palavra comum
// de outra prateleira ("Cinto Porta Ferramentas" tem "cinto", de Moda), mas
// nao vence o bloqueio da propria prateleira ("kit ferramentas confeitaria")
// nem prioridade maior ("maleta de ferramentas infantil" segue Infantil).
// A taxonomia pode trocar a lista pelo campo keywordsFortes da categoria.
const KEYWORDS_FORTES_PADRAO = { ferramentas: ['ferramenta'] };
function keywordsFortesDe(id, def) {
  return Array.isArray(def?.keywordsFortes) ? def.keywordsFortes : (KEYWORDS_FORTES_PADRAO[id] || []);
}

function porTitulo(titulo) {
  const t = normSing(titulo);
  if (!t) return null;

  // Primeiro passo: o que cada prateleira casou no titulo.
  const casados = [];
  for (const [id, def] of Object.entries(_taxo.categorias || {})) {
    const fortes    = keywordsFortesDe(id, def).filter(k => contemTermo(t, k));
    const marcas    = (def.marcas || []).filter(k => contemTermo(t, k));
    const positivas = [...new Set([...(def.keywords || []).filter(k => contemTermo(t, k)), ...fortes])];
    if (positivas.length || marcas.length) casados.push({ id, def, marcas, positivas, forte: fortes.length > 0 });
  }

  let melhor = null;
  for (const c of casados) {
    const { id, def } = c;
    const outros = casados.filter(o => o.id !== c.id).flatMap(o => [...o.positivas, ...o.marcas]);
    // Marca e um sinal mais forte que palavra solta: "Mustela" so aparece em
    // produto infantil, enquanto "hidratante" aparece em qualquer prateleira.
    const marcas    = c.marcas.filter(k => !_absorvido(k, outros));
    const positivas = c.positivas.filter(k => !_absorvido(k, outros));
    if (!positivas.length && !marcas.length) continue;
    const bloqueada = (def.bloqueio || []).find(b => contemTermo(t, b));
    // Marca da prateleira + palavra da prateleira vencem o bloqueio
    // (22/11/2026): "Klein Tools Alicate ... com faca" caia no bloqueio "faca"
    // do grupo Ferramentas. So a marca nao basta — "Faca Tramontina" segue
    // barrada, porque Tramontina tambem faz cozinha.
    if (bloqueada && !(marcas.length && positivas.length)) {
      if (!melhor) melhor = { categoria: null, confianca: 0.3, _p: -1, _n: -1,
        sinal: 'bloqueio:' + normSing(bloqueada) + ' vs ' + normSing(marcas[0] || positivas[0]) };
      continue;
    }
    const cand = {
      categoria: id,
      confianca: marcas.length ? 0.9 : 0.85,
      sinal: (marcas.length ? 'marca:' : 'titulo:') + normSing(marcas[0] || positivas[0]),
      // Prioridade resolve a sobreposicao legitima entre prateleiras: uma
      // sandalia infantil e as duas coisas, e quem decide qual grupo recebe e a
      // taxonomia, nao a contagem de palavras. Marca conta em dobro no empate.
      _p: Number(def.prioridade) || 0,
      _f: c.forte ? 1 : 0,
      _n: positivas.length + marcas.length * 2,
      forte: !!c.forte,
    };
    if (c.forte && !marcas.length) cand.sinal = 'titulo-forte:' + normSing(keywordsFortesDe(id, def).find(k => contemTermo(t, k)) || positivas[0]);
    if (!melhor || melhor.categoria === null
        || cand._p > melhor._p
        || (cand._p === melhor._p && (cand._f || 0) > (melhor._f || 0))
        || (cand._p === melhor._p && (cand._f || 0) === (melhor._f || 0) && cand._n > melhor._n)) melhor = cand;
  }
  if (melhor) { delete melhor._n; delete melhor._p; delete melhor._f; }
  return melhor;
}

// Titulo de prateleira prioritaria vence a trilha (04/12/2026): "Kit Infantil
// Widi Care Jubinha Shampoo" tem trilha Beleza > Cuidados com o Cabelo e virava
// beleza_higiene, embora o titulo diga Infantil (prioridade maior). Quando o
// titulo casa com prateleira de prioridade MAIOR que a da trilha, vale o
// titulo. Palavra forte da prateleira no titulo (campo keywordsFortes da
// taxonomia, ex.: tequila, whisky) vence trilha de prioridade IGUAL (regra do
// Davi, 04/12/2026: "tequila, pelo proprio nome, ja vai para Bebidas"). O
// bloqueio da propria prateleira continua valendo porque quem decide e o
// porTitulo ("taca de vinho" fica indefinida, t.categoria null, e a trilha
// fica). Prioridade menor, ou igual sem palavra forte: segue a trilha.
function tituloDePrioridadeMaior(r, titulo, caminho) {
  if (!r || !r.categoria || !titulo) return null;
  const t = porTitulo(titulo);
  if (!t || !t.categoria || t.categoria === r.categoria) return null;
  const defT = _taxo.categorias?.[t.categoria] || {};
  const pT = Number(defT.prioridade) || 0;
  const pR = Number(_taxo.categorias?.[r.categoria]?.prioridade) || 0;
  if (!(pT > pR || (pT === pR && t.forte === true))) return null;
  // segmentosBloqueio da prateleira prioritaria continua valendo contra a trilha
  const segs = String(caminho || '').split('>').map(s => normSing(s)).filter(Boolean);
  const bloq = (defT.segmentosBloqueio || []).map(normSing);
  if (segs.some(s => bloq.includes(s))) return null;
  return { ...t, sinal: t.sinal + ' > trilha:' + r.categoria };
}

/**
 * Classifica um produto. Nunca lanca e nunca faz rede.
 * @returns {{categoria: string|null, confianca: number, sinal: string, nome: string|null}}
 */
export function classificarProduto({ titulo, asin, loja, trilha } = {}) {
  const vazio = { categoria: null, confianca: 0, sinal: 'sem-taxonomia', nome: null };
  if (!_taxo.categorias || !Object.keys(_taxo.categorias).length) return vazio;

  try {
    // 0. Trilha informada por quem chama (ex.: path_from_root da API do ML).
    // Vem antes do cache porque e a trilha DESTE produto, agora — o cache e
    // memoria de uma leitura anterior, que pode ser de outro anuncio.
    // Aceita a trilha em texto ("A > B > C", como o radar do ML devolve) ou
    // como { caminho }.
    const _trilha = typeof trilha === 'string' ? trilha : (trilha?.caminho || '');
    if (_trilha) {
      const r = porTrilha(_trilha);
      if (r) {
        const alt = tituloDePrioridadeMaior(r, titulo, _trilha);
        if (alt) return { ...alt, nome: _taxo.categorias[alt.categoria]?.nome || alt.categoria };
        return { ...r, nome: _taxo.categorias[r.categoria]?.nome || r.categoria };
      }
    }

    // 1. Trilha em cache — a fonte mais confiavel que existe hoje.
    if (asin && _cache[asin]) {
      const r = porTrilha(_cache[asin].caminho);
      if (r) {
        const alt = tituloDePrioridadeMaior(r, titulo, _cache[asin].caminho);
        if (alt) return { ...alt, nome: _taxo.categorias[alt.categoria]?.nome || alt.categoria };
        return { ...r, nome: _taxo.categorias[r.categoria]?.nome || r.categoria };
      }
    }

    // 2. Titulo.
    const t = porTitulo(titulo);
    if (t) {
      // ASIN sem trilha conhecida entra na fila de enriquecimento: da proxima
      // vez a decisao vem do breadcrumb e nao das palavras.
      if (asin && !_cache[asin] && /^B[A-Z0-9]{9}$/.test(String(asin))) enfileirarEnriquecimento(asin);
      return { ...t, nome: t.categoria ? (_taxo.categorias[t.categoria]?.nome || t.categoria) : null };
    }

    if (asin && !_cache[asin] && /^B[A-Z0-9]{9}$/.test(String(asin))) enfileirarEnriquecimento(asin);
    return { categoria: null, confianca: 0, sinal: 'sem-sinal', nome: null };
  } catch (e) {
    console.warn('[CAT] Falha ao classificar "' + String(titulo).slice(0, 60) + '":', e.message);
    return vazio;
  }
}

// ── Curadoria do grupo de nicho ──────────────────────────────────────────────
// Classificar diz em que prateleira o produto cai; curadoria diz se ele merece
// o GRUPO daquele nicho. Sao perguntas diferentes: a parafusadeira "48V" sem
// marca e ferramenta (classificacao certa), mas quem entra num grupo de
// ferramentas desconfia dela na hora. O filtro vale SO para a trilha do nicho —
// os grupos gerais recebem a oferta exatamente como antes.
//
// Configuracao por categoria em tsp/categorias.json, campo curadoriaNicho:
//   marcas[]                       marca reconhecida passa direto
//   semMarca.voltagemMaxima        barra "48V", "88V" (bateria inflada); tensao
//                                  de tomada (110/127/220) nunca conta
//   semMarca.quedaMinimaVsMediana  % minimo abaixo da mediana de 30 dias
//   semMarca.semSerie              'barra' (padrao) ou 'libera' quando o produto
//                                  ainda nao tem historico de preco suficiente
// Categoria sem curadoriaNicho: nada muda.
const DIAS_MATURIDADE_SERIE = 5;   // mesmo corte do veredito em sombra do server.js

export function avaliarCuradoriaNicho(categoria, { titulo, stats } = {}) {
  try {
    const cur = categoria ? _taxo.categorias?.[categoria]?.curadoriaNicho : null;
    if (!cur || cur.ativo === false) return { ok: true, regra: 'sem-curadoria' };

    const t = normSing(titulo);
    const marca = (cur.marcas || []).find(m => contemTermo(t, m));
    if (marca) return { ok: true, regra: 'marca:' + normSing(marca) };

    const sm = cur.semMarca || {};
    const vMax = Number(sm.voltagemMaxima);
    if (vMax > 0) {
      // norm() junta "48V" num token so ("48v"); "48 V" vira dois. Os dois casam.
      const volts = [...norm(titulo).matchAll(/(?:^| )(\d{2,3}) ?v(?= |$)/g)]
        .map(m => Number(m[1])).filter(v => v < 100);
      const inflada = volts.find(v => v > vMax);
      if (inflada) {
        return { ok: false, regra: 'voltagem',
          motivo: 'sem marca reconhecida e ' + inflada + 'V no titulo (limite ' + vMax + 'V)' };
      }
    }

    const qMin = Number(sm.quedaMinimaVsMediana);
    if (qMin > 0) {
      const maduro = !!(stats && Number(stats.dias) >= DIAS_MATURIDADE_SERIE
                        && Number.isFinite(Number(stats.quedaVsMediana)));
      if (!maduro) {
        if (sm.semSerie === 'libera') return { ok: true, regra: 'sem-serie-liberado' };
        return { ok: false, regra: 'sem-serie',
          motivo: 'sem marca reconhecida e sem historico de preco para provar a queda' };
      }
      const q = Number(stats.quedaVsMediana);
      if (q < qMin) {
        return { ok: false, regra: 'queda',
          motivo: 'sem marca reconhecida e so ' + q + '% abaixo da mediana de 30 dias (minimo ' + qMin + '%)' };
      }
    }
    return { ok: true, regra: 'sem-marca-aprovado' };
  } catch (e) {
    // Falha de curadoria nunca segura oferta: sem veredito, o nicho segue como era.
    console.warn('[CAT] Curadoria de nicho falhou:', e.message);
    return { ok: true, regra: 'erro' };
  }
}

/** A categoria e confiavel o bastante para decidir roteamento sozinha? */
export function categoriaConfiavel(cls) {
  return !!(cls && cls.categoria && cls.confianca >= (_taxo.limiarConfianca ?? 0.7));
}

/** Categorias que devem ser espelhadas no grupo do operador (modo observacao). */
export function espelhaNoOperador(cls) {
  const lista = _taxo.espelhoOperador || [];
  return !!(cls && cls.categoria && lista.includes(cls.categoria));
}

// ── Enriquecimento em background ─────────────────────────────────────────────
const UA_NAV = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 '
             + '(KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

function enfileirarEnriquecimento(asin) {
  if (_filaEnriq.includes(asin) || _filaEnriq.length >= ENRIQ_MAX_FILA) return;
  _filaEnriq.push(asin);
  if (!_enriqRodando) { _enriqRodando = true; setTimeout(rodarEnriquecimento, ENRIQ_PAUSA_MS); }
}

async function rodarEnriquecimento() {
  while (_filaEnriq.length) {
    const asin = _filaEnriq.shift();
    try {
      const achado = await trilhaDaPaginaAmazon(asin);
      if (achado) {
        _cache[asin] = { ...achado, fonte: 'pagina', visto: new Date().toISOString().slice(0, 10) };
        salvarCache();
        console.log('[CAT] ' + asin + ' -> ' + achado.caminho);
      }
    } catch (e) {
      console.warn('[CAT] Enriquecimento de ' + asin + ' falhou:', e.message);
    }
    await new Promise(r => setTimeout(r, ENRIQ_PAUSA_MS));
  }
  _enriqRodando = false;
}

// Mesma leitura de breadcrumb usada no relatorio de desempenho: bloco
// wayfinding-breadcrumbs, com o title da pagina como segunda tentativa.
export async function trilhaDaPaginaAmazon(asin) {
  const res = await fetch('https://www.amazon.com.br/dp/' + asin, {
    headers: {
      'User-Agent': UA_NAV,
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'pt-BR,pt;q=0.9,en;q=0.8',
      'Upgrade-Insecure-Requests': '1',
      'Sec-Fetch-Dest': 'document',
      'Sec-Fetch-Mode': 'navigate',
      'Sec-Fetch-Site': 'none',
    },
    redirect: 'follow',
    signal: AbortSignal.timeout(20000),
  });
  if (!res.ok) return null;
  const html = await res.text();

  const bloco = html.match(/wayfinding-breadcrumbs_feature_div([\s\S]{0,4000}?)<\/ul>/);
  if (bloco) {
    const trilha = [...bloco[1].matchAll(/>\s*([^<>]{2,60}?)\s*</g)]
      .map(m => m[1].trim())
      .filter(t => t && t !== '\u203a' && !/^&\w+;$/.test(t));
    if (trilha.length) return { categoria: trilha[0], caminho: trilha.slice(0, 5).join(' > ') };
  }
  const titulo = (html.match(/<title>([\s\S]{0,200}?)<\/title>/) || [, ''])[1].trim();
  const dep = (titulo.match(/Amazon\.com\.br\s*:\s*([^:|]{3,60})\s*$/) || [])[1];
  if (dep) return { categoria: dep.trim(), caminho: dep.trim() };
  return null;
}

// Diagnostico legivel para o grupo do operador: mostra o que decidiu, nao so
// o rotulo. Sem isso, avaliar acerto do classificador vira adivinhacao.
export function explicarClassificacao(cls) {
  if (!cls || !cls.categoria) {
    return 'indefinida' + (cls?.sinal ? ' (' + cls.sinal + ')' : '');
  }
  return (cls.nome || cls.categoria)
    + ' — confianca ' + Math.round((cls.confianca || 0) * 100) + '%'
    + ' (' + cls.sinal + ')';
}
