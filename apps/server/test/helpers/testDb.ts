/// `url`, but only if its database ends in `_test`: the tests empty every table.
export function testDatabase(url = ''): string {
	if (!URL.parse(url)?.pathname.endsWith('_test')) {
		throw new Error('the tests need a database ending in _test');
	}
	return url;
}
