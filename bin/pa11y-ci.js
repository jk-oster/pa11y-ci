#!/usr/bin/env node

//
// This is the entry-point for the command line test
// runner. This uses the function defined in the
// `lib/pa11y-ci.js` file and passes in command line
// options.
//
'use strict';

const cheerio = require('cheerio');
const fetch = require('node-fetch');
const fs = require('fs');
const pa11yCi = require('..');
const path = require('path');
const globby = require('globby');
const protocolify = require('protocolify');
const pkg = require('../package.json');
const {Command} = require('commander');
const commander = new Command();

// Here we're using Commander to specify the CLI options
commander
	.version(pkg.version)
	.usage('[options] <paths / urls>')
	.option(
		'-c, --config <path / JSON string>',
		'the path to a JSON or JavaScript config file, or a JSON string'
	)
	.option(
		'-s, --sitemap <url>',
		'the path to a sitemap'
	)
	.option(
		'-f, --sitemap-find <pattern>',
		'a pattern to find in sitemaps. Use with --sitemap-replace'
	)
	.option(
		'-r, --sitemap-replace <string>',
		'a replacement to apply in sitemaps. Use with --sitemap-find'
	)
	.option(
		'-x, --sitemap-exclude <pattern>',
		'a pattern to find in sitemaps and exclude any url that matches'
	)
	.option(
		'-j, --json',
		'Output results as JSON'
	)
	.option(
		'-T, --threshold <number>',
		'permit this number of errors, warnings, or notices, otherwise fail with exit code 2',
		'9999999999'
	).option(
		'--reporter <reporter>',
		'the reporter to use. Can be a npm module or a path to a local file.'
	)
	.allowExcessArguments()
	.parse(process.argv);

// Parse the args into valid paths using glob and protocolify
const urls = globby.sync(commander.args, {
	// Ensure not-found paths (like "google.com"), are returned
	nonull: true
}).map(protocolify);

// Start the promise chain to actually run everything
const options = commander.opts();
// Whether the built-in JSON reporter already owns stdout, in which case
// the `--json` flag must not write a second JSON document
let jsonReporterOwnsStdout = false;
Promise.resolve()
	.then(() => {
		// Load config based on the `--config` flag
		return loadConfig(options.config);
	})
	.then(config => {
		// Load a sitemap from the `--sitemap` flag or the config
		if (options.sitemap || config.sitemap) {
			return loadSitemapIntoConfig(options, config);
		}
		return config;
	})
	.then(config => {
		// Override config reporters with CLI argument
		if (options.reporter) {
			config.defaults.reporters = [options.reporter];
		}
		jsonReporterOwnsStdout = hasJsonReporter(config.defaults.reporters);
		// Actually run Pa11y CI
		return pa11yCi(urls.concat(config.urls || []), config.defaults);
	})
	.then(report => {
		// Output JSON if asked for it, unless the JSON reporter
		// already wrote the report (or the report file name) to stdout
		if (options.json && !jsonReporterOwnsStdout) {
			process.stdout.write(`${JSON.stringify(report, (key, value) => {
				if (value instanceof Error) {
					return {
						message: value.message
					};
				}
				return value;
			})}\n`);
		}
		// Decide on an exit code based on whether
		// errors are below threshold or everything passes
		if (report.errors >= parseInt(options.threshold, 10) && report.passes < report.total) {
			exitProcess(2);
		} else {
			exitProcess(0);
		}
	})
	.catch(error => {
		// Handle any errors
		console.error(error.message);
		exitProcess(1);
	});

// Exit once stdout has been flushed. A plain `process.exit` can truncate
// piped output, and `process.stdout.end` makes later writes throw.
function exitProcess(code) {
	process.exitCode = code;
	process.stdout.write('', () => process.exit(code));
}

// Whether the built-in JSON reporter is among the configured reporters
function hasJsonReporter(reporters) {
	if (!Array.isArray(reporters)) {
		return false;
	}
	const jsonReporterPath = require.resolve('../lib/reporters/json.js');
	return reporters.some(reporter => {
		if (Array.isArray(reporter)) {
			[reporter] = reporter;
		}
		if (typeof reporter !== 'string') {
			return false;
		}
		const isLocalJsonReporter = reporter.startsWith('.') &&
			path.resolve(process.cwd(), reporter) === jsonReporterPath;
		return reporter === 'json' || reporter === jsonReporterPath || isLocalJsonReporter;
	});
}

// This function loads the JSON or JavaScript config
// file specified by the user. It checks for config
// files in the following order:
//   - no extension (JSON)
//   - cjs extension (JavaScript)
//   - js extension (JavaScript)
//   - json extension (JSON)
function loadConfig(configPath) {
	const inlineConfig = parseConfigString(configPath);
	if (inlineConfig) {
		return Promise.resolve(defaultConfig(inlineConfig));
	}

	return new Promise((resolve, reject) => {
		configPath = resolveConfigPath(configPath);
		let config;
		try {
			config = loadLocalConfigUnmodified(configPath) || loadConfigModule(configPath);

			if (options.config && !config) {
				return reject(new Error(
					`The config file / JSON string "${configPath}" could not be loaded`
				));
			}
		} catch (error) {
			return reject(
				new Error(`There was a problem loading "${configPath}":\n${error.stack}`)
			);
		}

		// Allow loaded configs to return a promise
		Promise.resolve(config).then(loadedConfig => {
			resolve(defaultConfig(loadedConfig || {}));
		});
	});
}

// Parse the config when it is passed as a JSON string rather than a file path
function parseConfigString(value) {
	try {
		const parsedConfig = JSON.parse(value);
		if (parsedConfig && typeof parsedConfig === 'object' && !Array.isArray(parsedConfig)) {
			return parsedConfig;
		}
	} catch {
		// Not a JSON string, so load the config from a file path
	}
	return null;
}

// Resolve the config path, and make sure it's
// relative to the current working directory
function resolveConfigPath(configPath) {
	// Specify a default
	configPath = configPath || '.pa11yci';
	if (!path.isAbsolute(configPath)) {
		configPath = path.join(process.cwd(), configPath);
	}
	const extensionPattern = /\.(cjs)?(js)?(json)?$/;
	if (extensionPattern.test(configPath)) {
		configPath = configPath.replace(extensionPattern, '');
	}
	return configPath;
}

// Load the config file using the exact path that
// was passed in
function loadLocalConfigUnmodified(configPath) {
	try {
		return JSON.parse(fs.readFileSync(configPath, 'utf-8'));
	} catch (error) {
		if (error.code !== 'ENOENT') {
			throw error;
		}
	}
}

function loadConfigModule(pathWithoutExtension) {
	return loadConfigModuleWithExtension(pathWithoutExtension, 'cjs') ||
		loadConfigModuleWithExtension(pathWithoutExtension, 'js') ||
		loadConfigModuleWithExtension(pathWithoutExtension, 'json');
}

function loadConfigModuleWithExtension(pathWithoutExtension, extension) {
	try {
		return require(`${pathWithoutExtension}.${extension}`);
	} catch (error) {
		if (error.code !== 'MODULE_NOT_FOUND') {
			throw error;
		}
	}
}

// Tidy up and default the configurations found in
// the file the user specified.
function defaultConfig(config) {
	config.urls = config.urls || [];
	config.defaults = config.defaults || {};
	config.defaults.log = config.defaults.log || console;
	// 	Setting to undefined rather than 0 allows for a fallback to the default
	config.defaults.wrapWidth = process.stdout.columns || undefined;
	if (options.json) {
		delete config.defaults.log;
	}
	return config;
}

// Return the first value that is neither `undefined` nor `null`
function firstDefined(...values) {
	return values.find(value => value !== undefined && value !== null);
}

// Load a sitemap from a remote URL, parse out the
// URLs, and add them to an existing config object
function loadSitemapIntoConfig(program, initialConfig) {
	const sitemapFindPattern = firstDefined(program.sitemapFind, initialConfig.sitemapFind);
	const sitemapFind = sitemapFindPattern ?
		new RegExp(sitemapFindPattern, 'gi') :
		null;
	const sitemapReplace = firstDefined(program.sitemapReplace, initialConfig.sitemapReplace) || '';
	const sitemapExcludePattern = firstDefined(
		program.sitemapExclude,
		initialConfig.sitemapExclude
	);
	const sitemapExclude = sitemapExcludePattern ?
		new RegExp(sitemapExcludePattern, 'gi') :
		null;

	function getUrlsFromSitemap(sitemapUrl, config) {
		return Promise.resolve()
			.then(() => fetch(sitemapUrl))
			.then(response => response.text())
			.then(body => {
				const $ = cheerio.load(body, {xmlMode: true});

				const isSitemapIndex = $('sitemapindex').length > 0;
				if (isSitemapIndex) {
					return Promise.all($('sitemap > loc').toArray().map(element => {
						return getUrlsFromSitemap($(element).text(), config);
					})).then(configs => {
						return configs.pop();
					});
				}

				$('url > loc').toArray().forEach(element => {
					let url = $(element).text();
					if (sitemapExclude && url.match(sitemapExclude)) {
						return;
					}
					if (sitemapFind) {
						url = url.replace(sitemapFind, sitemapReplace);
					}
					config.urls.push(url);
				});

				return config;
			})
			.catch(error => {
				if (error.stack && error.stack.includes('node-fetch')) {
					throw new Error(`The sitemap "${sitemapUrl}" could not be loaded`);
				}
				throw new Error(`The sitemap "${sitemapUrl}" could not be parsed`);
			});
	}

	const sitemapUrl = firstDefined(program.sitemap, initialConfig.sitemap);
	return getUrlsFromSitemap(sitemapUrl, initialConfig);
}
