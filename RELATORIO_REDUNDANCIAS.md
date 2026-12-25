# Relatório de redundâncias — backoffice CONSTIL

Análise read-only da árvore atual do projeto (inclui arquivos ainda não versionados).
Não foram alterados ficheiros de código, configuração ou migrations.

> **Atualização de 24/12/2026 — projeto remoto vinculado.** O Supabase respondeu:
> 33 funções ACTIVE, todas com conteúdo igual ao local; `auth/` e `auth-api/`
> **não** estão publicadas; existem 5 migrations só no remoto e nenhuma das 44
> locais consta do histórico remoto. Os números de duplicação mantêm-se; as
> suposições sobre o que estaria publicado foram corrigidas abaixo. Análise de
> arquitetura, fluxos, riscos e decisões: [RELATORIO_ARQUITETURA.md](RELATORIO_ARQUITETURA.md)
> e [mapa interativo](MAPA_ARQUITETURA_INTERATIVO.html).
>
> **Atualização 25/12/2026:** o frontend atual usa o checkout real
> (`create-stripe-checkout`/`verify-stripe-payment` em modo `stripe_live`) e,
> no modo simulado, `mock-stripe`; este último também é usado para
> `validate-coupon` em qualquer modo. Essas três funções não se apagam antes
> de migrar o checkout. Ver [PLANO_LIMPEZA_PRODUCAO.md](PLANO_LIMPEZA_PRODUCAO.md).

## Resumo executivo

| Métrica | Valor |
|---|---:|
| Ficheiros TypeScript | 106 |
| Linhas físicas de TypeScript | 38.716 |
| Pastas de Edge Functions | 36 |
| Grupos de ficheiros com hash SHA-256 idêntico | 11 |
| Ficheiros excedentes só nesses grupos | 13 |
| Linhas excedentes nos principais núcleos duplicados | **≈10.777 (27,8% do TS)** |

O projeto tem três gerações de API convivendo (`user-api`, `user-api-test` e
`user-api-v1-5`) e os mesmos núcleos de email/assinatura copiados por várias
funções. Isto já produz divergência real: as versões têm rotas diferentes, a
reescrita modular importa tipos de um ficheiro que não existe (23 ficheiros) e
há um endpoint que devolve a service role key.

## 1. Duplicação literal e quase literal (prioridade máxima)

### 1.1 `emailAutomationCore.ts` — 6 cópias

| Localização | Linhas | Situação |
|---|---:|---|
| [ai-chat/emailAutomationCore.ts](supabase/functions/ai-chat/emailAutomationCore.ts) | 1.138 | Cópia literal |
| [estimate-esign/emailAutomationCore.ts](supabase/functions/estimate-esign/emailAutomationCore.ts) | 1.138 | Cópia literal |
| [process-estimate-followups/emailAutomationCore.ts](supabase/functions/process-estimate-followups/emailAutomationCore.ts) | 1.138 | Cópia literal |
| [user-api/emailAutomationCore.ts](supabase/functions/user-api/emailAutomationCore.ts) | 1.138 | Cópia literal |
| [sendgrid-inbound/emailAutomationCore.ts](supabase/functions/sendgrid-inbound/emailAutomationCore.ts) | 734 | Versão antiga, praticamente idêntica à de baixo (99,7%) |
| [sendgrid-webhook/emailAutomationCore.ts](supabase/functions/sendgrid-webhook/emailAutomationCore.ts) | 734 | Versão antiga, praticamente idêntica à de cima (99,7%) |

- As quatro cópias de 1.138 linhas têm o mesmo SHA-256.
- As duas de 734 linhas coincidem em 99,7% das linhas normalizadas e **todo o
  seu conteúdo não vazio existe na versão de 1.138**.
- 25 funções têm corpo idêntico nos 6 ficheiros (ex.: `computeNextActionAt`,
  `classifyProviderOutcome`, `generateReplyTokenHex`, `signReplyToken`,
  `normalizeEmailAddress`, `interpolateEmailTemplate`).
- **Excesso: ≈4.882 linhas.** Qualquer correção de segurança/automação de email
  tem de ser repetida em 4 a 6 sítios; facilmente fica dessincronizada.

**Destino:** um único módulo em `supabase/functions/_shared/` (ex.:
`_shared/emailAutomationCore.ts`), importado pelos seis entrypoints.

### 1.2 `estimateSigningCore.ts` — 4 cópias

| Localização | Linhas |
|---|---:|
| [ai-chat/estimateSigningCore.ts](supabase/functions/ai-chat/estimateSigningCore.ts) | 1.048 |
| [user-api/estimateSigningCore.ts](supabase/functions/user-api/estimateSigningCore.ts) | 1.048 |
| [estimate-esign/estimateSigningCore.ts](supabase/functions/estimate-esign/estimateSigningCore.ts) | 1.101 |
| [process-estimate-followups/estimateSigningCore.ts](supabase/functions/process-estimate-followups/estimateSigningCore.ts) | 1.101 |

As duas versões são ~97% iguais (99,7% do corpo das funções comuns). As de
1.101 linhas apenas acrescentam código recente. 17 funções têm corpo idêntico
nos 4 ficheiros, entre elas `createServerSigningSession`,
`buildCustomerEstimateEmailHtml`, `appendSigningLinkToPdf` e
`prepareVerifiedSigningSend`.

**Excesso: ≈3.197 linhas.** Mesmo destino do núcleo de email.

### 1.3 `auth/` vs `auth-api/` — pasta copiada

Sete ficheiros TypeScript são **byte a byte idênticos** nas duas pastas:
`admin.ts`, `auth.ts`, `credits.ts`, `email.ts`, `payments.ts`, `profile.ts`,
`security.ts` (**2.698 linhas por conjunto**). `files.zip` também é idêntico e
está duplicado nas duas pastas.

As únicas diferenças são os dois `index.ts`:

- `auth/index.ts` (removido na Fase 0) tinha 310 linhas e duplicava dentro
  do próprio ficheiro a validação de token e usa prefixos `/auth/` e `/user-api/`.
- `auth-api/index.ts` (removido na Fase 0) tinha 95 linhas e um
  fluxo único de autenticação/rate limit.

O [deno.json](deno.json#L3) aponta `dev`/`start` para `auth-api` e o
[config.toml](supabase/config.toml#L2) só configura `auth-api`. Isso é apenas
configuração local. A lista remota (24/12/2026) tem 33 funções ACTIVE e
**nenhuma** chamada `auth` ou `auth-api`: as duas pastas são cópias não
publicadas. Remover ambas do repositório e corrigir o `deno.json`; não há
necessidade de escolher entre elas para produção.

O `files.zip` guarda uma versão antiga dos 7 módulos; nenhum dos seus conteúdos
coincide com os ficheiros atuais. É um artefacto obsoleto, não uma fonte.

**Excesso só em cópias TS exatas/antigas: 10.777 linhas (27,8% do projeto).**
Este número não inclui as sobreposições abaixo.

## 2. Três gerações da API a fazer o mesmo trabalho

| Ficheiro | Linhas | Rotas | Observação |
|---|---:|---:|---|
| [user-api/index.ts](supabase/functions/user-api/index.ts) | 2.675 | 29 | Monólito atual segundo [extrutura.md](supabase/functions/extrutura.md#L18); contém email, signing, Stripe e créditos |
| [user-api-test/index.ts](supabase/functions/user-api-test/index.ts) | 3.556 | 41 | Monólito paralelo, apesar do nome "test"; tem `sendgrid/*`, `/start-free` e `/check-free-eligibility` |
| [user-api-v1-5/index.ts](supabase/functions/user-api-v1-5/index.ts) | 424 + handlers | 25 ativas | Reescrita modular; publicada ACTIVE, 23 imports para `_lib/types.ts` inexistente e 7 rotas em falta |

### 2.1 `user-api` e `user-api-test` já divergiram

- 4 rotas existem só em `user-api`: `email-stats`, `followup-action`,
  `send-direct-email`, `template/send-estimate/capabilities`.
- 16 rotas existem só em `user-api-test` (14 `sendgrid/*`, `start-free`,
  `check-free-eligibility`).
- `user-api-test` embute os helpers do SendGrid: **15 funções de envio/utilitários
  (252 linhas) têm corpo idêntico** às de
  [sendgrid/index.ts](supabase/functions/sendgrid/index.ts) (`sendOtpEmail`,
  `sendEstimateEmail`, `sendInvoiceEmail`, `sendProposalEmail`,
  `sendResetPasswordEmail`, `sendMultipleEmails`, etc.). Por comparação de
  linhas, ≈691 linhas não vazias (≈58% do `sendgrid/index.ts`) aparecem também
  em `user-api-test`.
- [sendgrid/index.ts](supabase/functions/sendgrid/index.ts) tem 15 rotas; 14 estão
  duplicadas como `sendgrid/*` no `user-api-test` (a exceção é `contact`).

Ou seja: **três implementações independentes dos mesmos endpoints** (mais o
SendGrid autónomo). Corrigir uma não corrige as outras.

### 2.2 A reescrita `user-api-v1-5` está incompleta e com imports de tipos em falta

- [user-api-v1-5/index.ts](supabase/functions/user-api-v1-5/index.ts#L16) importa
  `./_lib/types.ts`. Esse ficheiro **não existe**; o mesmo import aparece em
  **23 ficheiros** (todos os handlers e os barrels).
- Só tem **25 rotas ativas** (26 entradas; `GET /sendgrid/health` está comentada
  na [linha 86](supabase/functions/user-api-v1-5/index.ts#L86)).
- Faltam 7 rotas que `user-api` tem: `email-stats`, `followup-action`,
  `invoice-generated`, `send-direct-email`, `template/send-estimate`,
  `template/send-estimate/capabilities`, `template/send-invoice`.
- Em sentido inverso, tem 3 rotas que `user-api` não tem: `check-free-eligibility`,
  `start-free`, `stripe-webhook`.

**Estado remoto:** a função está ACTIVE (v40, atualizada em 02/10/2026) e o
conteúdo é igual ao local. Logo, não é correto afirmar que “não corre” em
runtime: o import é `import type`, que o transpilador pode apagar. O que está
provado é que o type-check falha por `_lib/types.ts` não existir e que a
paridade funcional não existe (25 rotas ativas vs. 29 em `user-api`). Testar o
endpoint antes de decidir entre completar ou arquivar.

**Recomendação:** não apagar `user-api` ainda. Se a modularização é o plano
(como diz o `extrutura.md`), primeiro criar `_lib/types.ts`, portar as 7 rotas
em falta e provar paridade; depois trocar o frontend e só então remover
`user-api`, `user-api-test`, `auth` e os endpoints duplicados. Se a
modularização for abandonada, congelar `user-api` e remover as outras duas
geracões numa alteração separada.

## 3. Outros resíduos e duplicações fortes

| Item | Evidência | Ação |
|---|---|---|
| Formulário de contacto duplicado | [contact-form/index.ts](supabase/functions/contact-form/index.ts) (99 linhas) e [contact-form-1/index.ts](supabase/functions/contact-form-1/index.ts) (120) têm o mesmo contrato, tabela e fluxo; `-1` tem validação extra | Escolher um (provavelmente `contact-form-1`) e remover o outro |
| Webhook GHL duplicado e hard-coded | [sync-contact-to-ghl/index.ts](supabase/functions/sync-contact-to-ghl/index.ts#L6) e [retry-pending-ghl-sync/index.ts](supabase/functions/retry-pending-ghl-sync/index.ts#L6) repetem a mesma URL de webhook e o mesmo mapeamento/pós-processamento | Extrair cliente GHL; mover URL para secret; confirmar rotação da URL exposta |
| Pagamentos em vários sítios | [create-stripe-checkout](supabase/functions/create-stripe-checkout/index.ts), [verify-stripe-payment](supabase/functions/verify-stripe-payment/index.ts), [stripe-webhook](supabase/functions/stripe-webhook/index.ts), [mock-stripe](supabase/functions/mock-stripe/index.ts) vs. os mesmos fluxos dentro de `user-api`, `user-api-test` e `user-api-v1-5` (ex.: [handlers/payments](supabase/functions/user-api-v1-5/handlers/payments/create-checkout.ts)) | Confirmar no frontend/logs quais são chamados; manter um só fluxo por operação |
| Email genérico antigo | [send-email/index.ts](supabase/functions/send-email/index.ts) envia um email fixo "Your Estimate Details" a partir de um Gmail alheio (`hnhtechsolutions...`); não usa templates nem BD | Candidato a apagar após confirmar que ninguém o invoca |
| Cliente Fireworks duplicado | [ai-chat/index.ts](supabase/functions/ai-chat/index.ts#L108) e [process-email-ai/index.ts](supabase/functions/process-email-ai/index.ts#L10) chamam a mesma API com wrappers próprios | Unificar helper de IA em `_shared/` |
| `_shared/cors.ts` subaproveitado | 28 ficheiros definem o seu próprio `corsHeaders`; `_shared/cors.ts` só é importado por 3 (`contact-form`, `contact-form-1`, `meta-capi`). Há ainda 15 definições locais de `json` e 22 `fetch` diretos ao SendGrid em 16 ficheiros | Adotar `_shared/` para CORS/respostas/validação/envio de email |
| Política de rate limit repetida | 7 funções de rate limit em 6 ficheiros (`auth/security.ts`, `auth-api/security.ts`, `user-api`, `user-api-test`, `user-api-v1-5/_lib/rate-limit.ts`, `constil-remodel`) | Unificar no `_shared`; dar atenção a diferenças de identificação (IP vs userId) |
| Dependências em versões diferentes | `@supabase/supabase-js@2` via esm.sh em 36 imports e `npm:@supabase/supabase-js@2.57.2` em 3; `deno.land/std` em 0.168.0 (8x), 0.190.0 (3x), 0.177.0 (1x) e 0.224.0 (1x); 9 inicializações de `new Stripe(...)` | Fixar versões num `deno.json`/import map e partilhar os clientes |
| Pacote npm sem uso | [package.json](package.json#L3) declara `@sendgrid/mail`, mas nenhum `.ts` o importa (o envio é por `fetch` ou wrappers) | Remover dependência e `package-lock.json` associado, se não houver tooling Node |
| Lixo na raiz | `test-env.ts`, `test-env-simple.ts` e `teste.ts` não eram testes e foram removidos na Fase 0; o [README](README.md) contém comandos de `git` colados, não documentação do projeto | Escrever README real; acrescentar testes a sério |

### 3.1 Resíduos de risco que devem ser tratados antes da limpeza cosmética

- [reveal-service-key/index.ts](supabase/functions/reveal-service-key/index.ts#L54)
  devolve `SUPABASE_SERVICE_ROLE_KEY` a qualquer utilizador com papel `admin`.
  O próprio [extrutura.md](supabase/functions/extrutura.md#L11) diz que
  `get-secrets` deve ser deletado; o equivalente continua no repositório.
  Remover o endpoint e, se alguma vez foi alcançável, rodar a chave.
- `mock-stripe` e `promote-to-admin` também continuam presentes apesar de o
  `extrutura.md` os marcar para desativar/remover.
- A URL de webhook GHL está escrita em dois ficheiros de código, uma duplicação
  que também é exposição de segredo.

Estes pontos não são "redundância" no sentido de código repetido, mas são
resíduos de versões antigas e merecem a mesma limpeza.

## 4. Redundância nas migrations

> **Ressalva remota:** `supabase migration list --linked` mostra que nenhuma
> das 44 migrations locais consta como aplicada no remoto, que tem 5 migrations
> próprias. As duplicações descritas nesta secção são do histórico **local** e
> não foram confirmadas como policies em produção. Antes de mexer, fazer
> baseline/`db pull`; nunca aplicar as migrations locais em cima do remoto.

As migrations já aplicadas não devem ser editadas/apagadas. O que se segue
justifica uma **nova migration** de consolidação; serve também para perceber
porque o histórico não é uma fonte fiável do estado atual.

### 4.1 `pdf_jobs` foi criada e "corrigida" duas vezes

- [20260422150330_...sql](supabase/migrations/20260422150330_c947e3de-9c8c-4a40-bc88-0f5013a47e00.sql#L9)
  cria o tipo `pdf_job_status`, a tabela `pdf_jobs`, 3 índices e 4 policies
  (insert/view/update de utilizador + admin).
- [20260424000002_fix_pdf_jobs.sql](supabase/migrations/20260424000002_fix_pdf_jobs.sql#L3)
  adiciona `ai_estimate_id`, `filename`, `file_url`.
- [20260424000003_pdf_jobs_async.sql](supabase/migrations/20260424000003_pdf_jobs_async.sql#L11)
  volta a criar o mesmo tipo/tabela (no-op), adiciona de novo os mesmos 3
  campos e cria **outras 3 policies de utilizador com nomes diferentes**.
  Os `DROP POLICY IF EXISTS` das linhas 28–45 só removem os nomes novos, nunca
  os nomes originais.
- **Resultado num ambiente criado só com o histórico local:** 6 policies de
  utilizador (3 antigas + 3 novas) e a policy de admin. Semanticamente são
  redundantes e tornam a auditoria de RLS confusa. Uma nova migration deve fazer
  `DROP POLICY` das três antigas
  ("Users can insert own pdf jobs", "Users can view own pdf jobs",
  "Users can update own pdf jobs").

### 4.2 Colunas re-adicionadas

- [20260424000000_fix_credit_packages.sql](supabase/migrations/20260424000000_fix_credit_packages.sql)
  re-adiciona 14 colunas que já existiam: 9 criadas em `20260221...` e 5 em
  `20260325...` (todas as 14 são duplicadas). Por usarem `IF NOT EXISTS`, são
  um no-op e o ficheiro não contém correção efetiva.
- [20260424000001_align_schema.sql](supabase/migrations/20260424000001_align_schema.sql)
  re-adiciona `invoices.logo_url`, `invoices.signature_url`,
  `estimates.logo_url`, `estimates.signature_url`, que já vinham de
  `20260417...` — 4 no-ops.
- A migration `20260311214632_...` recria em massa **45 policies com o mesmo
  nome** das de `20260220`/`20260221`, fazendo `DROP POLICY` antes. Isso parece
  uma correção intencional de RLS, não lixo; não a remover do histórico.

## 5. Ordem de limpeza recomendada (sem executar alterações agora)

1. **Confirmar o que o frontend chama.** A lista remota já foi confirmada:
   33 funções ACTIVE, conteúdo igual ao local, `auth`/`auth-api` não publicadas.
   O repositório não tem frontend nem logs; o `extrutura.md` está desatualizado (fala em
   `contact-support`/`get-secrets`, mas os ficheiros atuais são
   `submit-support-query`/`contact-form*` e `reveal-service-key`). Listar as
   URLs chamadas pelo frontend e medir utilização antes de apagar.
2. **Segurança primeiro:** remover `reveal-service-key`, rodar a service role
   key se necessário, retirar as URLs GHL do código e rodá-las.
3. **Núcleos partilhados:** mover `emailAutomationCore` e `estimateSigningCore`
   para `_shared/`, atualizar os imports e rodar verificação Deno.
4. **Escolher uma geração de API.** Completar `user-api-v1-5` (começar por
   `_lib/types.ts` e pelas 7 rotas em falta), validar paridade e só depois
   retirar `user-api` e `user-api-test`. Retirar `auth/` e `auth-api/` já: não
   estão publicadas.
5. **Remover duplicados pequenos:** `contact-form` vs `contact-form-1`,
   `send-email`, wrappers de pagamento antigos, `mock-stripe` (desativar),
   `promote-to-admin`, `files.zip`, scripts de rascunho.
6. **Migrations:** criar uma migration nova que remova as policies antigas de
   `pdf_jobs`; no futuro, evitar migrations "fix" que só repetem
   `ADD COLUMN IF NOT EXISTS`. Só fazer squash do histórico num ambiente
   limpo/reset, nunca numa base de dados onde já foram aplicadas.
7. **Tooling:** remover `@sendgrid/mail`, unificar versões Deno, criar README
   e testes mínimos. Só depois fazer a limpeza de nomes e docs.

## 6. Metodologia

- Hashes SHA-256 de todos os ficheiros para confirmar cópias exatas.
- Similaridade linha-a-linha (SequentialMatcher, linhas normalizadas não vazias
  e não comentadas) entre os 103 `.ts` de `supabase/functions`.
- Extração e hash do corpo de funções para confirmar funções idênticas entre
  ficheiros diferentes.
- Comparação dos conjuntos de rotas declaradas em `user-api`, `user-api-test`,
  `user-api-v1-5` e `sendgrid`.
- Verificação de imports relativos existentes e inventário de `CREATE TABLE`,
  policies e colunas nas 44 migrations.

Limitação: sem acesso ao painel Supabase, ao frontend ou a logs de produção,
não é possível afirmar quais das funções duplicadas estão realmente publicadas
e chamadas. O relatório distingue "cópia confirmada" de "candidato a remover,
validar primeiro".
