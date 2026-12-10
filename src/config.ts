import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';

const esquema = z.object({
  emitente: z
    .object({
      cnpj: z.string().default('11222333000181'),
      codMunicipio: z.string().default('3550308'),
    })
    .prefault({}),
  tomador: z
    .object({
      cnpj: z.string().default('99888777000100'),
      nome: z.string().default('ACME LTDA'),
    })
    .prefault({}),
  servico: z
    .object({
      cTribNac: z.string().default('010101'),
      cNBS: z.string().default('115025000'),
      descricao: z.string().default('PRESTAÇÃO DE SERVIÇOS'),
    })
    .prefault({}),
  valorPadrao: z.number().positive().default(5000),
  /** % aproximado dos tributos do Simples na nota (ME/EPP exige; é a alíquota efetiva do DAS). */
  percentualTributosSN: z.number().min(0).max(100).default(6),
  certificadoPfx: z.string().min(1),
  pastaSaida: z.string().min(1),
  pastaEstado: z.string().default(join(homedir(), '.local', 'share', 'fiscal-mcp')),
  ambiente: z.enum(['producao', 'producao-restrita']),
});

export type Config = z.infer<typeof esquema>;

export const CAMINHO_PADRAO = join(homedir(), '.config', 'fiscal-mcp', 'config.json');

export function carregarConfig(caminho: string = CAMINHO_PADRAO): Config {
  let bruto: unknown;
  try {
    bruto = JSON.parse(readFileSync(caminho, 'utf8'));
  } catch (e) {
    throw new Error(`Não consegui ler a configuração em ${caminho}: ${(e as Error).message}`);
  }
  const r = esquema.safeParse(bruto);
  if (!r.success) {
    const campos = r.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new Error(`Configuração inválida em ${caminho}: ${campos}`);
  }
  if (r.data.ambiente === 'producao') return r.data;
  // Nota de teste não pode bloquear a real da mesma competência nem sobrescrever o PDF dela.
  return {
    ...r.data,
    pastaEstado: join(r.data.pastaEstado, 'producao-restrita'),
    pastaSaida: join(r.data.pastaSaida, 'producao-restrita'),
  };
}
