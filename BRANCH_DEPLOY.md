# 分支合并与部署说明

每次部署前，先更新远端：

```bash
git switch feature/sunwentong
git pull --ff-only

git switch test
git pull --ff-only
git merge --no-ff feature/sunwentong
git push origin test
```

部署时使用本次 `test` 分支的具体 commit：

```bash
DEPLOY_SHA=$(git rev-parse HEAD)
```

部署成功后，反向同步到长期开发分支：

```bash
git switch feature/sunwentong
git pull --ff-only
git merge --no-ff origin/test
git push origin feature/sunwentong
```

要点：不用 CI；先拉最新、合并、确认无冲突、推送，再按固定 SHA 部署。
