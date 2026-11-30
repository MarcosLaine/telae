# Telaé — loja virtual

Loja: https://telaebolsas.vercel.app/
Painel admin: https://telaebolsas.vercel.app/admin.html

## Como funciona
- **Site estático** (HTML/CSS/JS, sem build) hospedado de graça na Vercel (deploy automático a cada push no GitHub).
- **Supabase** (plano grátis) guarda produtos, categorias, pedidos e configurações; faz o login do painel e guarda as fotos.
- **Cada bolsa tem dois botões:**
  - **Quero esta** → tela de finalizar compra no site: dados da cliente, CEP com frete automático (Melhor Envio) ou retirada, e pagamento por **Pix ou cartão no Mercado Pago**. Quando o pagamento é aprovado o pedido fica "Pago" no painel e o estoque da peça baixa sozinho.
  - **Quero personalizar** → abre o WhatsApp da loja com "Olá! Gostei da Bolsa X e queria personalizar".
- Enquanto o Mercado Pago não estiver conectado no painel, "Quero esta" abre o WhatsApp (como antes).
- Edge Function `loja` (`supabase/functions/loja`): cota o frete, cria o pagamento, recebe as notificações do Mercado Pago e confirma o pagamento consultando a API do Mercado Pago (Verify JWT desligado). Tokens ficam na tabela `store_secrets`, que o navegador não lê.

## Ativar as vendas (Raquel, no painel → Loja → Vendas pelo site)
1. **Mercado Pago**: developers.mercadopago.com.br → Suas integrações → Criar aplicação (Pagamentos online / Checkout Pro) → Credenciais de produção → ativar → copiar o **Access Token** (APP_USR-...) e colar no painel. A conta precisa ter uma chave Pix cadastrada.
2. **Melhor Envio**: criar conta em melhorenvio.com.br → Integrações → Permissões de acesso → Gerar novo token (marcar cálculo de fretes) → colar no painel.
3. Preencher **CEP de onde as bolsas são enviadas** e conferir a caixa padrão (peso e medidas).
4. Em cada bolsa pronta (como na foto): desmarcar "Sob encomenda" e colocar estoque 1.

## Liberar o primeiro administrador
1. Abra o painel e clique em **Primeiro acesso? Criar conta** → confirme pelo e-mail recebido.
2. No Supabase (projeto `telae-bolsas`) → **Table Editor → admins → Insert row** → coloque o mesmo e-mail → Save.
3. Recarregue o painel. Daí em diante, novos admins podem ser adicionados pela aba **Admins**.

## O que dá para alterar no painel
Pedidos (pagos pelo site, status, rastreio, copiar dados da etiqueta) · Produtos (fotos, preço, oferta, cores, pronta entrega com estoque ou sob encomenda, peso/medidas para frete) · Categorias · Loja (tokens do Mercado Pago e Melhor Envio, CEP de envio, retirada, textos, WhatsApp) · Admins.

## Observações
- Os preços cadastrados inicialmente são **provisórios** — ajuste no painel.
- No plano grátis, o Supabase pausa o projeto após 7 dias sem nenhum acesso; basta reativar no dashboard.
- Banco: `supabase/schema.sql`, `supabase/seed.sql`, `supabase/patch-001.sql` e `supabase/patch-002.sql` (vendas pelo site).

## Supabase sempre ativo
O plano grátis pausa o projeto após 7 dias sem uso. Dois pingues independentes fazem uma consulta real no banco:
- **GitHub Actions** (`.github/workflows/keepalive.yml`): a cada 2 dias; se falhar, o GitHub avisa por e-mail. Rodar na mão: aba *Actions → Manter Supabase ativo → Run workflow*.
- **Vercel Cron** (`vercel.json` → `/api/keepalive`): 1x por dia.
