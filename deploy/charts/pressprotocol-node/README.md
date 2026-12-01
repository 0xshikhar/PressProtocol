# PressProtocol Node Helm Chart

Deploy a persistent self-sovereign PressProtocol node (Fastify API gateway, embedded Helia IPFS blockstore, and Tor hidden service keys) to Kubernetes.

## Quick Install

```bash
helm upgrade --install pressprotocol-node ./deploy/charts/pressprotocol-node \
  --namespace pressprotocol \
  --create-namespace
```

## Optional Secret Configuration

Create a Secret containing optional `DATABASE_URL`, `ADMIN_API_KEY`, `PINATA_API_KEY`, `PINATA_SECRET_KEY`, `PINATA_JWT`, or `FEDERATION_PSK` keys and pass `--set existingSecret=<secret-name>`.

## Persistence

By default, a `10Gi` `PersistentVolumeClaim` (`ReadWriteOnce`) is mounted at `/data` to preserve the embedded store, cached blocks, node identity keys, and Tor onion hostnames across pod restarts.
