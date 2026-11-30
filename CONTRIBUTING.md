# Fluxo de Trabalho Git — Gerenciador de LXC

Este repositório utiliza uma estratégia estruturada de branches inspirada no Git Flow simplificado para isolar novas integrações (como o código vindo do Gemini Notebook) da branch principal de produção.

## Estrutura de Branches

| Branch | Finalidade | Regra |
| :--- | :--- | :--- |
| `main` | Código estável pronto para produção | Nunca comitar diretamente |
| `develop` | Integração contínua de funcionalidades | Base para novas branches |
| `feature/<escopo>` | Novas funcionalidades (ex.: `feature/notebook-lxc-api`) | Criada a partir de `develop` |
| `fix/<escopo>` | Correções de bugs não urgentes | Criada a partir de `develop` |
| `hotfix/<escopo>` | Correções críticas em produção | Criada a partir de `main` |

## Comandos do Dia a Dia

### 1. Iniciar uma nova funcionalidade
```bash
git checkout develop
git pull origin develop
git checkout -b feature/minha-funcionalidade
```

### 2. Padrão de Commits (Conventional Commits)
- `feat: ...` — nova funcionalidade
- `fix: ...` — correção de bug
- `refactor: ...` — refatoração sem mudança de comportamento
- `docs: ...` — documentação
- `chore: ...` — configuração, build, dependências

### 3. Finalizar e integrar em `develop`
```bash
npm run lint
npm run build
git checkout develop
git merge --no-ff feature/minha-funcionalidade
git branch -d feature/minha-funcionalidade
```
