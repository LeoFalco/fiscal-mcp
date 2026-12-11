import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { escreverJsonAtomico, filaDe } from './arquivos.js';
import { ANEXOS } from './simples.js';

/** O JSON não passa por shell, então ~ chegaria literal e viraria uma pasta chamada "~". */
const caminho = z
  .string()
  .min(1)
  .transform((p) => (/^~($|[\\/])/.test(p) ? join(homedir(), p.slice(1)) : p));

// O apelido entra no nome do PDF: barra criaria subpasta e : ? | falham no Windows.
export const APELIDO = /^[\w-]+$/;
export const REGRA_APELIDO = 'só letras, números, hífen e sublinhado';

export const AMBIENTES = ['producao', 'producao-restrita'] as const;

const cnpj = z.string().regex(/^\d{14}$/, 'CNPJ com 14 dígitos, sem pontuação');

const servico = z.object({
  cTribNac: z.string().min(1),
  cNBS: z.string().min(1),
  descricao: z.string().min(1),
});

const cliente = z.object({
  cnpj,
  nome: z.string().min(1),
  valorPadrao: z.number().positive(),
  servico: servico.optional(),
});

const simples = z.object({
  anexo: z.enum(ANEXOS),
  folhaMensal: z.number().min(0).default(0),
  inicioAtividade: z
    .string()
    .regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'AAAA-MM')
    .transform((t) => ({ ano: Number(t.slice(0, 4)), mes: Number(t.slice(5, 7)) }))
    .optional(),
});

const esquema = z
  .object({
    certificado: caminho,
    ambiente: z.enum(AMBIENTES).default('producao'),
    pastaSaida: caminho,
    pastaEstado: caminho.default(join(homedir(), '.local', 'share', 'fiscal-mcp')),
    emitente: z.object({
      cnpj,
      codMunicipio: z.string().regex(/^\d{7}$/, 'código IBGE com 7 dígitos'),
    }),
    /** % dos tributos do Simples na nota quando não há perfil do Simples para calcular a alíquota efetiva. */
    percentualTributosSN: z.number().min(0).max(100).optional(),
    simples: simples.optional(),
    servico,
    /** Começa vazio no onboarding; cadastrar_cliente acrescenta. */
    clientes: z.record(z.string().min(1), cliente).default({}),
    nomePdf: z.string().min(1).default('NFS-e {numero} {cliente} {AAAA}-{MM}.pdf'),
    /** Só o ambiente de demonstração por enquanto: produção ainda não tem autenticação. */
    integraContador: z.object({ ambiente: z.literal('demonstracao') }).optional(),
  })
  .refine((c) => c.simples || c.percentualTributosSN !== undefined, {
    message: 'informe simples (anexo e folha) ou percentualTributosSN',
    path: ['simples'],
  });

export type Config = z.infer<typeof esquema>;
type Servico = z.infer<typeof servico>;
export type ClienteNovo = z.input<typeof cliente>;
export type ClienteResolvido = {
  apelido: string;
  cnpj: string;
  nome: string;
  valorPadrao: number;
  servico: Servico;
};

export const CAMINHO_PADRAO = join(homedir(), '.config', 'fiscal-mcp', 'config.json');

/** Erro de validação do config; campos são os caminhos dos campos recusados, como simples ou emitente.cnpj. */
export class ConfigInvalida extends Error {
  constructor(
    caminho: string,
    readonly campos: string[],
    detalhes: string,
  ) {
    super(`Configuração inválida em ${caminho}: ${detalhes}`);
  }
}

export function carregarConfig(caminho: string): Config {
  let bruto: unknown;
  try {
    bruto = JSON.parse(readFileSync(caminho, 'utf8'));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new Error(
        `Ainda não há configuração em ${caminho}. Configure pela ferramenta configurar_empresa.`,
      );
    }
    throw new Error(`Não consegui ler a configuração em ${caminho}: ${(e as Error).message}`);
  }
  return validarConfig(bruto, caminho);
}

type EntradaConfig = z.input<typeof esquema>;
/** Campos a gravar; objetos aninhados mesclam campo a campo, então também são parciais. */
export type CamposEmpresa = {
  [K in keyof EntradaConfig]?: EntradaConfig[K] extends Record<string, unknown> | undefined
    ? Partial<EntradaConfig[K]>
    : EntradaConfig[K];
};

/**
 * Cria ou atualiza o config com os campos dados; os objetos aninhados mesclam campo a campo e
 * clientes não mudam aqui. Valida o arquivo inteiro antes de gravar.
 */
export function configurarEmpresa(caminho: string, campos: CamposEmpresa): Promise<Config> {
  // Ferramentas em paralelo leriam o mesmo config e a última escrita apagaria a outra.
  // shortcut: só serializa dentro do processo; duas sessões cadastrando juntas ainda perdem uma
  // escrita, usar a trava de src/trava.ts se isso aparecer.
  return filaDe(caminho)(async () => {
    let bruto: Record<string, unknown> = {};
    try {
      bruto = JSON.parse(await readFile(caminho, 'utf8'));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw new Error(`Não consegui ler a configuração em ${caminho}: ${(e as Error).message}`);
      }
    }
    const { clientes: _ignorado, ...resto } = campos;
    const atualizado: Record<string, unknown> = { ...bruto, ...resto };
    for (const [k, novo] of Object.entries(resto)) {
      const antes = bruto[k];
      if (eObjeto(novo) && eObjeto(antes)) atualizado[k] = { ...antes, ...novo };
    }
    const valido = validarConfig(atualizado, caminho);
    await escreverJsonAtomico(caminho, atualizado);
    return valido;
  });
}

const eObjeto = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

function validarConfig(bruto: unknown, caminho: string): Config {
  const r = esquema.safeParse(bruto);
  if (!r.success) {
    const { issues } = r.error;
    throw new ConfigInvalida(
      caminho,
      issues.map((i) => i.path.join('.')),
      issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
    );
  }
  const porCnpj = new Map<string, string>();
  for (const [apelido, c] of Object.entries(r.data.clientes)) {
    if (!APELIDO.test(apelido)) {
      throw new Error(`O apelido "${apelido}" em ${caminho}: ${REGRA_APELIDO}.`);
    }
    const outro = porCnpj.get(c.cnpj);
    if (outro) {
      throw new Error(
        `Os clientes ${outro} e ${apelido} têm o mesmo CNPJ (${c.cnpj}) em ${caminho}.`,
      );
    }
    porCnpj.set(c.cnpj, apelido);
  }
  if (r.data.ambiente === 'producao') return r.data;
  // Nota de teste não pode bloquear a real da mesma competência nem sobrescrever o PDF dela.
  return {
    ...r.data,
    pastaEstado: join(r.data.pastaEstado, 'producao-restrita'),
    pastaSaida: join(r.data.pastaSaida, 'producao-restrita'),
  };
}

/** Grava um cliente novo no config; valida o arquivo inteiro com as regras da subida. */
export function adicionarCliente(
  caminho: string,
  apelido: string,
  novo: ClienteNovo,
): Promise<void> {
  return filaDe(caminho)(async () => {
    const bruto = JSON.parse(await readFile(caminho, 'utf8')) as {
      clientes?: Record<string, unknown>;
    };
    if (bruto.clientes && Object.hasOwn(bruto.clientes, apelido)) {
      throw new Error(`O cliente "${apelido}" já está no config.`);
    }
    const atualizado = { ...bruto, clientes: { ...bruto.clientes, [apelido]: novo } };
    validarConfig(atualizado, caminho);
    await escreverJsonAtomico(caminho, atualizado);
  });
}

export function resolverCliente(cfg: Config, apelido?: string): ClienteResolvido {
  const apelidos = Object.keys(cfg.clientes);
  const escolhido = apelido ?? (apelidos.length === 1 ? apelidos[0] : undefined);
  const c =
    escolhido !== undefined && Object.hasOwn(cfg.clientes, escolhido)
      ? cfg.clientes[escolhido]
      : undefined;
  if (!c || escolhido === undefined) {
    const motivo = apelido ? `Cliente "${apelido}" não está no config.` : 'Informe o cliente.';
    throw new Error(`${motivo} Clientes: ${apelidos.join(', ')}.`);
  }
  return {
    apelido: escolhido,
    cnpj: c.cnpj,
    nome: c.nome,
    valorPadrao: c.valorPadrao,
    servico: c.servico ?? cfg.servico,
  };
}
