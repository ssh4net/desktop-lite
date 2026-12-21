import * as path from 'path'
import * as fs from 'fs'
import webpack from 'webpack'
import HtmlWebpackPlugin from 'html-webpack-plugin'
import { getReplacements } from './app-info'
import { highlighter as commonHighlighter } from './webpack.common'

const rootDir = path.resolve(__dirname, '..')
const outputDir = path.resolve(rootDir, 'out', 'tauri')
const shimsDir = path.resolve(__dirname, 'src', 'tauri-shims')

const isProd = process.env.NODE_ENV === 'production'
const replacements = getReplacements()

/**
 * Copy static assets (`app/static/common`, platform static files, `gemoji`
 * emoji.json if present) into `out/tauri` so `encodePathAsUrl(__dirname, ...)`
 * resolves cleanly from Tauri's embedded `frontendDist`.
 */
async function copyDirSafe(srcDir: string, dstDir: string): Promise<void> {
  await fs.promises.mkdir(dstDir, { recursive: true })
  for (const entry of await fs.promises.readdir(srcDir, {
    withFileTypes: true,
  })) {
    if (entry.name === '.git') {
      continue
    }
    const src = path.join(srcDir, entry.name)
    const dst = path.join(dstDir, entry.name)
    // Only license templates from choosealicense.com are needed (~588 KB vs 14 MB).
    if (entry.name === 'choosealicense.com') {
      const licensesSrc = path.join(src, '_licenses')
      try {
        const lstat = await fs.promises.stat(licensesSrc)
        if (lstat.isDirectory()) {
          await copyDirSafe(licensesSrc, path.join(dst, '_licenses'))
        }
      } catch {
        // Ignore missing _licenses directory.
      }
      continue
    }
    let stat: fs.Stats
    try {
      stat = await fs.promises.stat(src)
    } catch {
      // Skip dangling symlinks.
      continue
    }
    if (stat.isDirectory()) {
      await copyDirSafe(src, dst)
    } else if (stat.isFile()) {
      await fs.promises.copyFile(src, dst)
    }
  }
}

class CopyTauriStaticAssetsPlugin {
  public apply(compiler: webpack.Compiler): void {
    compiler.hooks.afterEmit.tapPromise(
      'CopyTauriStaticAssetsPlugin',
      async () => {
        const staticOut = path.join(outputDir, 'static')
        await fs.promises.rm(staticOut, { recursive: true, force: true })
        await fs.promises.mkdir(staticOut, { recursive: true })

        const commonDir = path.join(__dirname, 'static', 'common')
        try {
          await copyDirSafe(commonDir, staticOut)
        } catch {
          // Ignore if common static dir is absent.
        }

        const platformFolder =
          process.platform === 'darwin'
            ? 'darwin'
            : process.platform === 'win32'
            ? 'win32'
            : 'linux'
        const platformDir = path.join(__dirname, 'static', platformFolder)
        try {
          await copyDirSafe(platformDir, staticOut)
        } catch {
          // Ignore if platform static dir is absent.
        }
      }
    )
  }
}

const shim = (name: string) => path.join(shimsDir, `${name}.ts`)

const rendererConfig: webpack.Configuration = {
  name: 'tauri-renderer',
  mode: isProd ? 'production' : 'development',
  devtool: false,
  target: 'web',
  cache: {
    type: 'filesystem',
    cacheDirectory: path.resolve(
      rootDir,
      'node_modules',
      '.cache',
      'webpack-tauri-renderer'
    ),
    buildDependencies: {
      config: [__filename],
    },
  },
  entry: {
    renderer: path.resolve(__dirname, 'src', 'ui', 'index.tsx'),
  },
  output: {
    filename: '[name].js',
    path: outputDir,
    clean: false,
  },
  resolve: {
    extensions: ['.js', '.ts', '.tsx'],
    alias: {
      // Node core builtins -> Tauri Rust bridges & pure-JS shims
      // Use exact-match `$` so `fs` does not prefix-match `fs/promises`.
      fs$: shim('fs'),
      'fs/promises$': shim('fs-promises'),
      path$: shim('path'),
      os$: shim('os'),
      crypto$: shim('crypto'),
      url$: shim('url'),
      util$: shim('util'),
      querystring$: shim('querystring'),
      assert$: shim('assert'),
      stream$: shim('stream'),
      'stream/promises$': shim('stream-promises'),
      string_decoder$: shim('string-decoder'),
      net$: shim('net'),
      timers$: shim('timers'),
      async_hooks$: shim('async-hooks'),
      child_process$: shim('child-process'),
      buffer$: shim('buffer'),
      process$: shim('process'),
      events$: path.resolve(rootDir, 'node_modules', 'events'),

      // Electron + Git + Native addons -> Tauri Rust bridges & stubs
      electron$: shim('electron'),
      dugite$: shim('dugite'),
      keytar$: shim('keytar'),
      which$: shim('which'),
      'desktop-notifications$': shim('optional-stubs'),
      'desktop-trampoline$': shim('optional-stubs'),
      'registry-js$': shim('optional-stubs'),
      'app-path$': shim('optional-stubs'),
      'fs-admin$': shim('optional-stubs'),
      'windows-argv-parser$': shim('optional-stubs'),
      '@github/copilot-sdk$': shim('optional-stubs'),
      'source-map-support$': shim('source-map-support'),
    },
    fallback: {
      http: false,
      https: false,
      tls: false,
      zlib: false,
      tty: false,
      dns: false,
      v8: false,
      readline: false,
      perf_hooks: false,
    },
  },
  module: {
    rules: [
      {
        test: /\.tsx?$/,
        include: path.resolve(__dirname, 'src'),
        exclude: /node_modules/,
        use: [{ loader: 'ts-loader' }],
      },
      {
        test: /\.(scss|css)$/,
        use: ['style-loader', 'css-loader', 'sass-loader'],
      },
      {
        test: /\.(jpe?g|png|gif|ico|svg)$/,
        type: 'asset/resource',
      },
      {
        test: /\.cmd$/,
        type: 'asset/resource',
      },
    ],
  },
  plugins: [
    // Strip the `node:` URI prefix so webpack resolves through `resolve.alias`
    // instead of failing with UnhandledSchemeError.
    new webpack.NormalModuleReplacementPlugin(/^node:/, resource => {
      resource.request = resource.request.replace(/^node:/, '')
    }),
    new HtmlWebpackPlugin({
      template: path.join(__dirname, 'static', 'index.html'),
      chunks: ['renderer'],
      filename: 'index.html',
    }),
    new webpack.ProvidePlugin({
      Buffer: [shim('buffer'), 'Buffer'],
      process: [shim('process'), 'default'],
      setImmediate: [shim('timers'), 'setImmediate'],
      clearImmediate: [shim('timers'), 'clearImmediate'],
    }),
    new webpack.DefinePlugin({
      ...replacements,
      __APP_NAME__: JSON.stringify('GitHub Desktop Lite'),
      __DARWIN__:
        "(typeof window !== 'undefined' && window.__TAURI_HOST_INFO__ && window.__TAURI_HOST_INFO__.platform === 'darwin')",
      __WIN32__:
        "(typeof window !== 'undefined' && window.__TAURI_HOST_INFO__ && window.__TAURI_HOST_INFO__.platform === 'win32')",
      __LINUX__:
        "(typeof window !== 'undefined' && window.__TAURI_HOST_INFO__ && window.__TAURI_HOST_INFO__.platform === 'linux')",
      'process.platform':
        "(typeof window !== 'undefined' && window.__TAURI_HOST_INFO__ ? window.__TAURI_HOST_INFO__.platform : 'linux')",
      __PROCESS_KIND__: JSON.stringify('ui'),
      __dirname: JSON.stringify('/__app__'),
      __filename: JSON.stringify('/__app__/renderer.js'),
    }),
    new CopyTauriStaticAssetsPlugin(),
  ],
  infrastructureLogging: { level: 'error' },
}

const highlighterConfig: webpack.Configuration = {
  ...commonHighlighter,
  name: 'tauri-highlighter',
  mode: isProd ? 'production' : 'development',
  devtool: false,
  output: {
    ...commonHighlighter.output,
    path: outputDir,
  },
}

// eslint-disable-next-line no-restricted-syntax
export default [rendererConfig, highlighterConfig]
