# Add-on Carteira para BatteryHub

Ícone de carteira na barra de tarefas do Windows (via [Wireless Device Battery Monitor](https://github.com/ferloom/Wireless-Device-Battery-Monitor)) que mostra um card completo de **Faturas**, **Saldos** e **Investimentos** ao passar o mouse.

- **Clique no ícone:** abre o [Pluggy Passport Insights](https://passport.pluggy.ai/insights).
- **Ponto de alerta:** aparece no ícone da carteira se alguma fatura vencer em ≤ 2 dias (com valor > 0) ou algum cartão usar ≥ 80% do limite.
- **Atualização:** a cada 15 minutos direto do Worker, com cache local (`cache.json`) para abrir instantaneamente.

## Requisitos
- Python 3 com Pillow:
  ```powershell
  python -m pip install pillow
  ```

## Como instalar
1. Abra o **BatteryHub** → **Add-ons** → **Unofficial** → **From a file...**
2. Selecione `batteryhub-addon/addon.json` e aceite o aviso.
3. Crie o arquivo **`config.local.json`** dentro de `%LOCALAPPDATA%\BatteryHub\Addons\carteira\` (ele não fica no Git):
   ```json
   {
     "worker_url": "https://your-worker.your-subdomain.workers.dev",
     "widget_token": "SEU_WIDGET_TOKEN",
     "open_url": "https://passport.pluggy.ai/insights"
   }
   ```
4. Reinicie o add-on (desligue e ligue a chave na página dele).
