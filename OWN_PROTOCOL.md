# Protocolo próprio

`POST /v1/auth/login` cria ou recupera uma identidade em `auth_identities` e retorna `userId`, `accessToken`, `token` e `account`. O cliente deve enviar `provider`, `providerUserId`, `nick` e `region`.

`POST /v1/auth/refresh` renova o token de uma sessão autenticada. `GET /v1/accounts/me` retorna a conta atual. `PATCH /v1/me/nick` altera apenas o nick limpo; o `display_nick` e o código visual permanecem controlados pelo backend.

O fluxo de torneio usa `/v1/tournaments`, `/v1/tournaments/:id/join`, `/v1/tournaments/:id/checkin`, `/v1/tournaments/:id/matches`, `/v1/matches/:id/ready` e `/v1/matches/:id/results`. Salas HTTP usam `/v1/rooms`.

Este protocolo é próprio e não é uma implementação do wire protocol Photon/Quantum.
