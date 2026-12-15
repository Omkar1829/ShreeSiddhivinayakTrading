module.exports = {
  apps: [
    {
      name: 'siddhivinayak-backend',
      script: 'backend/server.js',
      // Keep a single process: OTP sessions, login lockouts, SSE clients and Socket.IO
      // rooms live in this process's memory. Cluster mode would split them across
      // workers (OTP verify would randomly fail). Move them to Redis before scaling out.
      instances: 1,
      exec_mode: 'fork',
      autorestart: true,
      watch: false,
      max_memory_restart: '500M',
      env: {
        NODE_ENV: 'development',
        PORT: 5050
      },
      env_production: {
        NODE_ENV: 'production',
        PORT: 5000
      },
      log_date_format: 'YYYY-MM-DD HH:mm:ss Z',
      error_file: './logs/pm2-error.log',
      out_file: './logs/pm2-out.log',
      merge_logs: true
    }
  ]
};
