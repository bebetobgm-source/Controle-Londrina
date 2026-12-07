// Interpreta frases curtas como "mercado 47,90 débito" ou "gasolina 150 no pix ontem"
// sem depender de internet. Quando a frase é ambígua, devolve null e o app pergunta ao servidor (Gemini).

import { CategoriaItem, FormaPagamento, Quem } from '../types';

export type TipoItem = 'gasto' | 'renda';

export interface ItemInterpretado {
  tipo: TipoItem;
  valor: number;
  categoria: string;
  subcategoria: string;
  descricao: string;
  forma_pagamento: FormaPagamento;
  quem: Quem | 'eu';
  data: string; // AAAA-MM-DD
  observacao?: string;
}

export interface ResultadoInterpretacao {
  itens: ItemInterpretado[];
  pergunta_saldo: boolean;
  transcricao?: string;
}

export const CATEGORIAS_GASTO = [
  'Mercado',
  'Alimentação Fora',
  'Combustível',
  'Farmácia e Saúde',
  'Lazer',
  'Casa e Manutenção',
  'Educação',
  'Vestuário',
  'Outros'
];

export const CATEGORIAS_RENDA = [
  'Música & Eventos',
  'Freelance & Serviços',
  'Vendas & Desapegos',
  'Bônus & Gratificação',
  'Rendimentos & Dividendos',
  'Outras Rendas Extras'
];

export function normalizar(t: string): string {
  return t
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

// palavra-chave (normalizada) -> [categoria, subcategoria preferida]
const PALAVRAS_CATEGORIA: Array<[RegExp, string, string?]> = [
  [/\b(ifood|delivery|rappi)\b/, 'Alimentação Fora', 'Delivery e iFood'],
  [/\b(lanche|lanches|pastel|hamburguer|hamburger|x-?tudo|x-?salada|cachorro quente|pizza|acai|sorvete)\b/, 'Alimentação Fora', 'Lanches e Pastel'],
  [/\b(almoco|almocamos|almocei|jantar|jantamos|jantei|restaurante|marmita|marmitex|self service)\b/, 'Alimentação Fora', 'Restaurante e Almoço'],
  [/\b(cafe|cafeteria|cappuccino)\b/, 'Alimentação Fora', 'Café e Padaria'],
  [/\b(padaria|pao|paes)\b/, 'Mercado', 'Padaria'],
  [/\b(acougue|carne|carnes|frango|churrasco)\b/, 'Mercado', 'Carnes'],
  [/\b(feira|hortifruti|sacolao|verdura|verduras|fruta|frutas|legumes)\b/, 'Mercado', 'Hortifrúti Semanal'],
  [/\b(produto de limpeza|produtos de limpeza|detergente|sabao)\b/, 'Mercado', 'Limpeza'],
  [/\b(mercado|supermercado|mercadinho|atacadao|assai|atacado|compras do mes|compra do mes)\b/, 'Mercado', 'Alimentos'],
  [/\b(gasolina|abasteci|abastecer|abastecimento|posto|combustivel)\b/, 'Combustível', 'Gasolina'],
  [/\b(etanol|alcool)\b/, 'Combustível', 'Etanol'],
  [/\b(estacionamento|zona azul)\b/, 'Combustível', 'Estacionamento'],
  [/\b(lavagem|lava jato|lava-jato|lavar o carro)\b/, 'Combustível', 'Lavagem'],
  [/\b(farmacia|remedio|remedios|medicamento|medicamentos|drogaria)\b/, 'Farmácia e Saúde', 'Medicamentos'],
  [/\b(consulta|exame|exames|medico|dentista|laboratorio)\b/, 'Farmácia e Saúde', 'Consultas e Exames'],
  [/\b(academia|crossfit|pilates)\b/, 'Farmácia e Saúde', 'Academia'],
  [/\b(netflix|spotify|streaming|disney|prime video|hbo|youtube premium|globoplay)\b/, 'Lazer', 'Assinaturas e Streaming'],
  [/\b(cinema|passeio|parque|teatro|show)\b/, 'Lazer', 'Passeio e Cinema'],
  [/\b(bar|cerveja|chopp|petisco|petiscos|boteco)\b/, 'Lazer', 'Bares e Petiscos'],
  [/\b(viagem|hotel|pousada|passagem)\b/, 'Lazer', 'Viagem'],
  [/\b(diarista|faxina|faxineira)\b/, 'Casa e Manutenção', 'Faxina e Diarista'],
  [/\b(conserto|reparo|encanador|eletricista|pedreiro|manutencao)\b/, 'Casa e Manutenção', 'Reparos e Consertos'],
  [/\b(utensilio|utensilios|panela|loja de utilidades)\b/, 'Casa e Manutenção', 'Utensílios'],
  [/\b(material escolar|livro|livros|apostila)\b/, 'Educação', 'Material e Livros'],
  [/\b(faculdade|curso|mensalidade da escola|escola)\b/, 'Educação', 'Faculdade e Cursos'],
  [/\b(sapato|tenis|sandalia|chinelo|calcado|calcados)\b/, 'Vestuário', 'Calçados'],
  [/\b(roupa|roupas|camisa|camiseta|calca|vestido|blusa|bermuda)\b/, 'Vestuário', 'Roupas'],
  [/\b(pet|petshop|pet shop|racao|veterinario|banho e tosa)\b/, 'Outros', 'Pet Shop e Veterinário'],
  [/\b(presente|presentes|amigo secreto)\b/, 'Outros', 'Presentes']
];

const PALAVRAS_RENDA = /\b(recebi|recebemos|ganhei|ganhamos|entrou|caiu na conta|vendi|vendemos|renda extra|me pagaram|pagaram)\b/;

function categoriaRenda(n: string): string {
  if (/\b(toquei|tocamos|casamento|show|evento|musica)\b/.test(n)) return 'Música & Eventos';
  if (/\b(vendi|vendemos|venda|desapego)\b/.test(n)) return 'Vendas & Desapegos';
  if (/\b(bonus|13|decimo terceiro|hora extra|gratificacao|plr)\b/.test(n)) return 'Bônus & Gratificação';
  if (/\b(rendimento|rendimentos|dividendo|dividendos|juros)\b/.test(n)) return 'Rendimentos & Dividendos';
  if (/\b(freela|freelance|aula|servico|consultoria|escova|corte)\b/.test(n)) return 'Freelance & Serviços';
  return 'Outras Rendas Extras';
}

// Encontra valores em reais. Aceita 47,90 | 47.90 | R$ 1.200 | 1.200,50 | 150 reais | 50 conto
const RE_VALOR = /(?:r\$\s*)?(\d{1,3}(?:\.\d{3})+(?:,\d{1,2})?|\d+(?:[.,]\d{1,2})?)(?:\s*(?:reais|real|conto|contos|pila))?/g;

export function extrairValores(n: string): number[] {
  const valores: number[] = [];
  const semDatas = n.replace(/\b\d{1,2}\/\d{1,2}(?:\/\d{2,4})?\b/g, ' ');
  let m: RegExpExecArray | null;
  RE_VALOR.lastIndex = 0;
  while ((m = RE_VALOR.exec(semDatas))) {
    let bruto = m[1];
    if (/^\d{1,3}(\.\d{3})+/.test(bruto)) {
      bruto = bruto.replace(/\./g, '').replace(',', '.');
    } else {
      bruto = bruto.replace(',', '.');
    }
    const v = parseFloat(bruto);
    // ignora números que são claramente outra coisa (ex.: "13º" sozinho, dia do mês colado em palavra)
    if (!isNaN(v) && v > 0 && v < 1000000) valores.push(Math.round(v * 100) / 100);
  }
  return valores;
}

function formaPagamento(n: string): FormaPagamento | null {
  if (/\bpix\b/.test(n)) return 'Pix';
  if (/\b(credito|cartao de credito|parcelado|parcelei|no cartao|cartao)\b/.test(n)) return 'Crédito';
  if (/\b(debito)\b/.test(n)) return 'Débito';
  if (/\b(dinheiro|especie|em maos)\b/.test(n)) return 'Dinheiro';
  return null;
}

function dataRelativa(n: string, hoje: Date): string {
  const d = new Date(hoje.getFullYear(), hoje.getMonth(), hoje.getDate());
  if (/\banteontem\b/.test(n)) d.setDate(d.getDate() - 2);
  else if (/\bontem\b/.test(n)) d.setDate(d.getDate() - 1);
  return isoLocal(d);
}

export function isoLocal(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function quemDaFrase(n: string, nomeEle?: string, nomeEla?: string): Quem | 'eu' {
  if (/\b(nos|casal|juntos|a gente|conjunto)\b/.test(n)) return 'Conjunto';
  const ele = nomeEle ? normalizar(nomeEle).split(' ')[0] : '';
  const ela = nomeEla ? normalizar(nomeEla).split(' ')[0] : '';
  if (ele && ele.length > 1 && new RegExp(`\\b${ele}\\b`).test(n)) return 'Ele';
  if (ela && ela.length > 1 && new RegExp(`\\b${ela}\\b`).test(n)) return 'Ela';
  return 'eu';
}

const RUIDO = new Set([
  'r$', 'reais', 'real', 'conto', 'contos', 'pila', 'no', 'na', 'nos', 'nas', 'de', 'do', 'da', 'em', 'com', 'pix',
  'debito', 'credito', 'cartao', 'dinheiro', 'ontem', 'anteontem', 'hoje', 'gastei', 'gastamos', 'paguei',
  'pagamos', 'comprei', 'compramos', 'foi', 'deu', 'um', 'uma', 'o', 'a', 'e', 'pelo', 'pela', 'via',
  'gastou', 'gastaram', 'pagou', 'comprou', 'recebi', 'recebemos', 'ganhei', 'ganhamos', 'gente', 'eu', 'ele', 'ela', 'meu', 'minha'
]);

function descricaoLimpa(original: string): string {
  const semNumeros = original.replace(/r\$\s*/gi, '').replace(/\d+(?:[.,]\d+)*/g, ' ');
  const palavras = semNumeros
    .split(/\s+/)
    .filter(p => p && !RUIDO.has(normalizar(p).replace(/[.,!?]/g, '')));
  const texto = palavras.join(' ').replace(/\s+/g, ' ').trim();
  if (!texto) return '';
  const curto = texto.length > 40 ? texto.slice(0, 40).trim() : texto;
  return curto.charAt(0).toUpperCase() + curto.slice(1);
}

export function ehPerguntaSaldo(n: string): boolean {
  return (
    /\b(quanto|qto|qnt)\b/.test(n) &&
    /\b(posso|podemos|pode|da|resta|sobra|sobrou|tenho|temos|falta|ainda)\b/.test(n) &&
    extrairValores(n).length === 0
  ) || /^(saldo|resumo|como estamos|como esta o mes)\??$/.test(n);
}

function subcategoriaValida(categoria: string, preferida: string | undefined, categorias: CategoriaItem[]): string {
  const ativas = categorias.filter(c => c.categoria === categoria && c.ativo === 'S').map(c => c.subcategoria);
  if (preferida && ativas.includes(preferida)) return preferida;
  return ativas[0] || 'Geral';
}

/**
 * Tenta entender a frase localmente. Devolve null quando não tem certeza
 * (sem valor, mais de um valor, ou categoria desconhecida) — aí o app consulta o servidor.
 */
export function interpretarLocal(
  texto: string,
  opcoes: { categorias: CategoriaItem[]; nomeEle?: string; nomeEla?: string; hoje?: Date }
): ResultadoInterpretacao | null {
  const n = normalizar(texto);
  if (!n) return null;
  if (ehPerguntaSaldo(n)) return { itens: [], pergunta_saldo: true };

  const valores = extrairValores(n);
  if (valores.length !== 1) return null;
  const valor = valores[0];
  const hoje = opcoes.hoje || new Date();
  const data = dataRelativa(n, hoje);
  const quem = quemDaFrase(n, opcoes.nomeEle, opcoes.nomeEla);
  const descricao = descricaoLimpa(texto);

  if (PALAVRAS_RENDA.test(n)) {
    return {
      itens: [
        {
          tipo: 'renda',
          valor,
          categoria: categoriaRenda(n),
          subcategoria: '',
          descricao: descricao || 'Renda extra',
          forma_pagamento: formaPagamento(n) || 'Pix',
          quem,
          data
        }
      ],
      pergunta_saldo: false
    };
  }

  for (const [re, categoria, sub] of PALAVRAS_CATEGORIA) {
    if (re.test(n)) {
      return {
        itens: [
          {
            tipo: 'gasto',
            valor,
            categoria,
            subcategoria: subcategoriaValida(categoria, sub, opcoes.categorias),
            descricao: descricao || categoria,
            forma_pagamento: formaPagamento(n) || 'Débito',
            quem,
            data
          }
        ],
        pergunta_saldo: false
      };
    }
  }
  return null;
}

/** Confere e corrige o que veio do servidor antes de gravar qualquer coisa. */
export function sanitizarItens(itens: unknown, categorias: CategoriaItem[], hoje = new Date()): ItemInterpretado[] {
  if (!Array.isArray(itens)) return [];
  const formas: FormaPagamento[] = ['Pix', 'Débito', 'Crédito', 'Dinheiro'];
  const hojeIso = isoLocal(hoje);
  const limite = new Date(hoje);
  limite.setDate(limite.getDate() - 62);
  const limiteIso = isoLocal(limite);
  const out: ItemInterpretado[] = [];
  for (const bruto of itens.slice(0, 10)) {
    if (!bruto || typeof bruto !== 'object') continue;
    const it = bruto as Record<string, unknown>;
    const valor = Math.round(Number(it.valor) * 100) / 100;
    if (!(valor > 0 && valor < 1000000)) continue;
    const tipo: TipoItem = it.tipo === 'renda' ? 'renda' : 'gasto';
    let categoria = String(it.categoria || '');
    if (tipo === 'gasto' && !CATEGORIAS_GASTO.includes(categoria)) categoria = 'Outros';
    if (tipo === 'renda' && !CATEGORIAS_RENDA.includes(categoria)) categoria = 'Outras Rendas Extras';
    const forma = formas.includes(it.forma_pagamento as FormaPagamento) ? (it.forma_pagamento as FormaPagamento) : tipo === 'renda' ? 'Pix' : 'Débito';
    const quemBruto = String(it.quem || 'eu');
    const quem: Quem | 'eu' = ['Ele', 'Ela', 'Conjunto'].includes(quemBruto) ? (quemBruto as Quem) : 'eu';
    let data = String(it.data || hojeIso);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(data) || data > hojeIso || data < limiteIso) data = hojeIso;
    const descricao = String(it.descricao || '').replace(/\s+/g, ' ').trim().slice(0, 60);
    out.push({
      tipo,
      valor,
      categoria,
      subcategoria: tipo === 'gasto' ? subcategoriaValida(categoria, String(it.subcategoria || ''), categorias) : '',
      descricao: descricao || categoria,
      forma_pagamento: forma,
      quem,
      data,
      observacao: typeof it.observacao === 'string' ? it.observacao.replace(/\s+/g, ' ').trim().slice(0, 200) : undefined
    });
  }
  return out;
}
