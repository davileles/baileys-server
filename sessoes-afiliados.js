// ── SESSOES DE AFILIADO (Captura Tica 2.16.0+, 15/12/2026) ───────────────────
// O coletor de comissoes (tudo-sobre-promos, GitHub Actions) le os paineis de
// afiliado da Amazon, do ML e da Shopee com o cookie de sessao. Antes esses
// cookies eram copiados a mao para os secrets AMAZON_COOKIE / ML_COOKIE /
// SHOPEE_COOKIE. Agora a extensao le os cookies do Chrome logado, testa cada
// sessao e manda as validas em POST /afiliados/sessoes (X-Extensao-Token).
// Aqui so guardamos em ./sessao/sessoes_afiliados.json, que sobe para o repo
// PRIVADO de dados (tsp/sessoes_afiliados.json) pelo sync-github.js; o coletor
// le de la antes de rodar (o arquivo vence o secret).
//
// Formato: { amazon: { cookie, em, versaoExtensao }, ml: {...}, shopee: {...} }
// O valor do cookie NUNCA vai para log nem para resposta (so loja e tamanho).

import { existsSync, readFileSync, writeFileSync, renameSync, mkdirSync } from 'fs';
import { agendarPush } from './sync-github.js';

const SESSAO_DIR = './sessao';
const NOME = 'sessoes_afiliados.json';
const CAMINHO = SESSAO_DIR + '/' + NOME;
const LOJAS = ['amazon', 'ml', 'shopee'];
const MIN_COOKIE = 20;
const MAX_COOKIE = 20000;

function escreverAtomico(caminho, dados) {
  const tmp = caminho + '.tmp';
  writeFileSync(tmp, dados, 'utf-8');
  renameSync(tmp, caminho);
}

function carregar() {
  try {
    if (!existsSync(CAMINHO)) return {};
    const d = JSON.parse(readFileSync(CAMINHO, 'utf-8'));
    return d && typeof d === 'object' && !Array.isArray(d) ? d : {};
  } catch (e) {
    console.warn('[sessoes-afiliados] arquivo ilegivel, recomecando vazio:', e.message);
    return {};
  }
}

/**
 * Recebe { versao, sessoes: { amazon?, ml?, shopee? }, testes? } da extensao.
 * So substitui as lojas enviadas e validas; as outras ficam como estavam.
 */
export function registrarSessoes(body) {
  const b = body && typeof body === 'object' ? body : {};
  const sessoes = b.sessoes && typeof b.sessoes === 'object' && !Array.isArray(b.sessoes) ? b.sessoes : null;
  if (!sessoes) return { ok: false, erro: 'corpo sem "sessoes"', gravadas: [], ignoradas: [] };
  const versaoExtensao = String(b.versao || '').slice(0, 20) || null;

  const gravadas = [], ignoradas = [];
  const validas = {};
  for (const [loja, valor] of Object.entries(sessoes)) {
    let motivo = null;
    if (!LOJAS.includes(loja)) motivo = 'loja desconhecida';
    else if (typeof valor !== 'string') motivo = 'cookie não é texto';
    else if (valor.length < MIN_COOKIE || valor.length > MAX_COOKIE) motivo = 'tamanho fora de ' + MIN_COOKIE + '-' + MAX_COOKIE;
    else if (/[\r\n]/.test(valor)) motivo = 'cookie com quebra de linha';
    if (motivo) { ignoradas.push({ loja: String(loja).slice(0, 30), motivo }); continue; }
    validas[loja] = valor;
  }

  if (Object.keys(validas).length) {
    const atual = carregar();
    const em = new Date().toISOString();
    for (const [loja, cookie] of Object.entries(validas)) {
      atual[loja] = { cookie, em, versaoExtensao };
      gravadas.push(loja);
    }
    if (!existsSync(SESSAO_DIR)) mkdirSync(SESSAO_DIR, { recursive: true });
    escreverAtomico(CAMINHO, JSON.stringify(atual, null, 1));
    agendarPush(NOME);
    console.log('[sessoes-afiliados] gravadas: ' + gravadas.map(l => l + ' (' + validas[l].length + ' chars)').join(', ')
      + (versaoExtensao ? ' · extensao ' + versaoExtensao : ''));
  }
  if (ignoradas.length) console.warn('[sessoes-afiliados] ignoradas: ' + ignoradas.map(i => i.loja + ' (' + i.motivo + ')').join(', '));
  const ok = gravadas.length > 0 || ignoradas.length === 0;
  return ok ? { ok, gravadas, ignoradas } : { ok, erro: 'nenhuma sessão válida no envio', gravadas, ignoradas };
}

/** Quando cada loja foi recebida, de qual versao e o tamanho. Nunca o cookie. */
export function estadoSessoes() {
  const atual = carregar();
  const out = {};
  for (const loja of LOJAS) {
    const s = atual[loja];
    if (!s || typeof s !== 'object') continue;
    out[loja] = { em: s.em || null, versaoExtensao: s.versaoExtensao || null, tamanho: typeof s.cookie === 'string' ? s.cookie.length : 0 };
  }
  return out;
}
