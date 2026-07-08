const path = require('path');

module.exports = {
  mode: 'production',
  entry: {
    // 完整混合场景（2 分钟，200 RPS）— 主入口
    'mixed-scenario': './src/scenarios/mixed-scenario.ts',
    // CI 冒烟场景（~30 秒，低压）— 复用同一套 exec 函数
    'smoke-scenario': './src/scenarios/smoke-scenario.ts',
  },
  output: {
    path: path.resolve(__dirname, 'dist'),
    filename: '[name].js',
    libraryTarget: 'commonjs',
  },
  resolve: {
    extensions: ['.ts', '.js'],
  },
  module: {
    rules: [
      {
        test: /\.ts$/,
        use: 'ts-loader',
        exclude: /node_modules/,
      },
    ],
  },
  target: 'node',
  stats: 'errors-only',
  // k6 内置模块不需要 webpack 打包（运行时注入）
  externals: /^k6(\/.*)?$/,
};
