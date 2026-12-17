module.exports = {
  apps: [
    {
      name: "image-processor",
      cwd: "/var/www/slides.flows.fineko.space/image-processor",
      script: "src/index.js",
      env: { NODE_ENV: "production", PORT: 3011 }
    },
    {
      name: "slide-builder",
      cwd: "/var/www/slides.flows.fineko.space/slide-builder",
      script: "src/index.js",
      env: { NODE_ENV: "production", PORT: 3012, PUPPETEER_TIMEOUT_MS: 60000 }
    },
    {
      name: "video-processor",
      cwd: "/var/www/slides.flows.fineko.space/video-processor",
      script: "src/index.js",
      env: { NODE_ENV: "production", PORT: 3013 }
    },
    {
      name: "remotion-renderer",
      cwd: "/var/www/slides.flows.fineko.space/remotion-renderer",
      script: "src/index.js",
      env: { NODE_ENV: "production", PORT: 3014 }
    }
  ]
};
