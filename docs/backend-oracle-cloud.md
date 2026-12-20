# Deploy to Oracle Cloud Always Free (No Cold Starts)

Your Rust backend runs24/7 on a genuinely free VM — no trial, no sleep, no credit card needed.

## Prerequisites

- Oracle Cloud account (free, no credit card required for Always Free)
- Your existing Neon Postgres connection string
- GitHub repo: `zenox-max/Unilorin-Map`

---

## Step 1: Create Oracle Cloud Account

1. Go to [cloud.oracle.com/free](https://cloud.oracle.com/free)
2. Click **Start for Free** — you'll need:
   - Email address
   - Country/region
   - Phone number (for verification)
3. Verify your email and phone
4. **No credit card required** for the Always Free tier

---

## Step 2: Create an Always Free VM

1. In the Oracle Cloud Console, go to **Compute → Instances → Create Instance**
2. Configure:
   - **Name:** `unilorin-api`
   - **Image:** Ubuntu 22.04 or 24.04 (or Oracle Linux)
   - **Shape:** 
     - **VM.Standard.E2.1.Micro** (AMD, 1 GB RAM) — simplest
     - **VM.Standard.A1.Flex** (ARM, up to 4 OCPU/24 GB) — more powerful, free forever
   - **SSH keys:** Generate a new key pair or paste your existing public key
3. Click **Create** and wait ~2 minutes
4. Note the **public IP address** from the instance details

---

## Step 3: SSH Into Your VM

```bash
# On your local machine (Windows/Mac/Linux)
ssh -i ~/.ssh/your-key ubuntu@YOUR_PUBLIC_IP
```

If you used Oracle Linux instead of Ubuntu, replace `ubuntu` with `opc`.

---

## Step 4: Install Rust and Dependencies

```bash
# Update system
sudo apt update && sudo apt upgrade -y

# Install Rust
curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y
source $HOME/.cargo/env

# Install build tools
sudo apt install -y build-essential pkg-config libssl-dev git

# Verify
rustc --version
cargo --version
```

---

## Step 5: Clone and Build Your Backend

```bash
# Clone the repo (use a personal access token if the repo is private)
git clone https://github.com/zenox-max/Unilorin-Map.git
cd Unilorin-Map/rust-backend

# Build in release mode (takes ~5-10 minutes on a micro instance)
cargo build --release --locked
```

---

## Step 6: Configure Environment Variables

Create a `.env` file (or use systemd environment file — see Step 7):

```bash
cat > /etc/unilorin-api.env << 'EOF'
APP_ENV=production
DATABASE_URL=postgresql://user:pass@ep-xxx.aws.neon.tech/neondb?sslmode=require
JWT_SECRET=your-jwt-secret-here
CORS_ORIGIN=https://unilorin-map.pages.dev,http://127.0.0.1:5173,http://127.0.0.1:4173,http://localhost:5173,http://localhost:4173
FRONTEND_URL=https://unilorin-map.pages.dev/
PUBLIC_API_URL=http://YOUR_PUBLIC_IP:8788
EOF
```

**Important:** Replace `YOUR_PUBLIC_IP` with your actual VM IP, and use your real Neon connection string and JWT secret.

---

## Step 7: Create a Systemd Service

```bash
sudo tee /etc/systemd/system/unilorin-api.service << 'EOF'
[Unit]
Description=UNILORIN Maps Rust API
After=network.target

[Service]
Type=simple
User=ubuntu
EnvironmentFile=/etc/unilorin-api.env
WorkingDirectory=/home/ubuntu/Unilorin-Map/rust-backend
ExecStart=/home/ubuntu/Unilorin-Map/rust-backend/target/release/unilorin-maps-rust
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
EOF
```

---

## Step 8: Open Firewall and Start

```bash
# Allow traffic on port 8788 (Oracle Cloud uses iptables by default)
sudo iptables -A INPUT -p tcp --dport 8788 -j ACCEPT

# Also allow HTTP/HTTPS if you want to add a reverse proxy later
sudo iptables -A INPUT -p tcp --dport 80 -j ACCEPT
sudo iptables -A INPUT -p tcp --dport 443 -j ACCEPT

# Save iptables rules (persists across reboots)
sudo apt install -y iptables-persistent
sudo netfilter-persistent save

# Enable and start the service
sudo systemctl daemon-reload
sudo systemctl enable unilorin-api
sudo systemctl start unilorin-api

# Check status
sudo systemctl status unilorin-api

# View logs
sudo journalctl -u unilorin-api -f
```

---

## Step 9: Test Your API

```bash
# From your local machine
curl http://YOUR_PUBLIC_IP:8788/api/health
```

Expected response: `{"db":true,"ok":true,"service":"unilorin-maps-rust"}`

---

## Step 10: Update Frontend to Use New Backend URL

Update `.env.local` and any production environment variables:

```env
VITE_API_URL=http://YOUR_PUBLIC_IP:8788
VITE_STUDIO_API_URL=http://YOUR_PUBLIC_IP:8788
```

Then rebuild and redeploy to Cloudflare Pages:

```bash
npm run build
npx wrangler pages deploy dist --project-name=unilorin-map
```

---

## Optional: Add HTTPS with Caddy (Recommended for Production)

For a proper HTTPS endpoint (needed for service workers, geolocation, etc.):

```bash
# Install Caddy
sudo apt install -y debian-keyring debian-archive-keyring apt-transport-https
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | sudo gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' | sudo tee /etc/apt/sources.list.d/caddy-stable.list
sudo apt update
sudo apt install -y caddy

# Configure Caddy
sudo tee /etc/caddy/Caddyfile << 'EOF'
api.yourdomain.com {
    reverse_proxy localhost:8788
}
EOF

# Start Caddy
sudo systemctl enable caddy
sudo systemctl restart caddy
```

Then update `CORS_ORIGIN` and `PUBLIC_API_URL` to use your domain instead of IP.

---

## Maintenance

### Update Backend After Code Changes

```bash
ssh -i ~/.ssh/your-key ubuntu@YOUR_PUBLIC_IP
cd ~/Unilorin-Map
git pull origin main
cd rust-backend
cargo build --release --locked
sudo systemctl restart unilorin-api
```

### Monitor Disk/RAM

```bash
# Disk usage
df -h

# RAM usage
free -h

# Service logs
sudo journalctl -u unilorin-api --since "1 hour ago"
```

### Backup Environment File

Your secrets are in `/etc/unilorin-api.env` — back this up securely!

---

## Troubleshooting

### Service won't start
```bash
sudo journalctl -u unilorin-api -n 50
```

### Connection refused from outside
- Check iptables: `sudo iptables -L INPUT -n`
- Check Oracle Cloud security list: Console → Networking → Virtual Cloud Networks → your VCN → Security Lists → add inbound rule for port 8788

### Database connection errors
- Verify Neon connection string has `?sslmode=require`
- Check Neon IP allowlist (add your VM's public IP)

### Build fails (out of memory)
On the AMD micro (1 GB RAM), add swap:

```bash
sudo fallocate -l 2G /swapfile
sudo chmod 600 /swapfile
sudo mkswap /swapfile
sudo swapon /swapfile
echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab
```

---

## Costs

| Item | Cost |
|------|------|
| AMD VM (E2.1.Micro) | **Free forever** |
| ARM VM (A1.Flex) | **Free forever** (up to 4 OCPU/24 GB) |
| Outbound data | 10 TB/month free |
| Neon Postgres | Free tier (already using) |
| Cloudflare Pages | Free (already using) |
| **Total** | **$0/month** |

---

## Comparison: Oracle vs Render

| Feature | Oracle Cloud | Render Free |
|---------|-------------|-------------|
| Cold starts | None | ~1 min after 15 min idle |
| Uptime | 24/7 | Sleeps |
| Cost | Free forever | Free (with sleep) |
| Setup | Manual (30 min) | One-click |
| HTTPS | Free via Caddy | Automatic |
| Scaling | Manual | Manual |

**Trade-off:** Oracle requires ~30 minutes of initial setup, but then it runs forever with zero cold starts and no sleep.
