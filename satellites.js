// var positionAndVelocity = satellite.sgp4(satrec, time);
module.exports = function (RED) {
    "use strict";
    var express = require("express");
    var path = require("path");
    const sockjs = require('sockjs');
    var https = require('https');

    var satellite = require('satellite.js').satellite;

    function httpsGet(url) {
        return new Promise(function(resolve, reject) {
            var maxRedirects = 5;
            function doGet(u, redirectCount) {
                https.get(u, function(res) {
                    if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
                        if (redirectCount >= maxRedirects) {
                            reject(new Error('Too many redirects'));
                            return;
                        }
                        var loc = res.headers.location;
                        if (loc.startsWith('/')) {
                            var parsed = new URL(u);
                            loc = parsed.origin + loc;
                        }
                        doGet(loc, redirectCount + 1);
                        return;
                    }
                    if (res.statusCode !== 200) {
                        reject(new Error('HTTP ' + res.statusCode + ' fetching ' + u));
                        res.resume();
                        return;
                    }
                    var body = '';
                    res.on('data', function(chunk) { body += chunk; });
                    res.on('end', function() { resolve(body); });
                }).on('error', function(err) { reject(err); });
            }
            doGet(url, 0);
        });
    }

    function parseTLEFile(fileURL) {
        return httpsGet(fileURL).then(function(satdata) {
            var sats = [];
            var lines = satdata.split('\r');
            for (var i = 0; i < lines.length; i++) {
                if (lines[i] !== undefined && lines[i+1] !== undefined && lines[i+2] !== undefined) {
                    var s = {};
                    s.name = lines[i].replace("\n", "").trim();
                    i++;
                    s.tle1 = lines[i].replace("\n", "").trim();
                    i++;
                    s.tle2 = lines[i].replace("\n", "").trim();
                    if (s.name && s.tle1 && s.tle2) {
                        sats.push(s);
                    }
                }
            }
            return sats;
        });
    }

    function createSatObject(id, satrec, timestamp) {
        if (!satrec || satrec.jdsatepoch === undefined) {
            return null;
        }
        var date = new Date(timestamp);
        var posvel = satellite.propagate(satrec, date);
        if (!posvel || !posvel.position || !posvel.velocity) {
            return null;
        }
        var gmst = satellite.gstimeFromDate(date);
        var latlng = satellite.eciToGeodetic(posvel.position, gmst);

        return {
            name: id,
            timestamp: timestamp,
            position: {
                x: posvel.position.x * 1000,
                y: posvel.position.y * 1000,
                z: posvel.position.z * 1000,
                lat: satellite.degreesLat(latlng.latitude),
                lon: satellite.degreesLong(latlng.longitude),
                alt: latlng.height * 1000
            },
            velocity: {
                x: posvel.velocity.x * 1000,
                y: posvel.velocity.y * 1000,
                z: posvel.velocity.z * 1000
            }
        }
    }

    /*
		TLE Node
		User has input their own TLE data
	*/
    function TLENode(config) {
        RED.nodes.createNode(this, config);
        this.satid = config.satid || '';
        this.tle1 = config.tle1 || '';
        this.tle2 = config.tle2 || '';

        var node = this;

        this.on('input', function (msg) {
            var satellites = [];

            // override satid if node value not filled in and passed suitable value
            if  ( (node.satid == '') && ('satid' in msg) )  {
                if ( (typeof msg.satid === 'string') && (msg.satid.length < 1024) ) {
                    node.satid = msg.satid = msg.satid.trim();
                }
            }
            // override tle1 if node value not filled in and passed suitable value
            if  ( (node.tle1 == '') && ('tle1' in msg) )  {
                if ( (typeof msg.tle1 === 'string') && (msg.tle1.length < 1024) ) {
                    node.tle1 = msg.tle1 = msg.tle1.trim();
                }
            }
            // override tle2 if node value not filled in and passed suitable value
            if  ( (node.tle2 == '') && ('tle2' in msg) )  {
                if ( (typeof msg.tle2 === 'string') && (msg.tle2.length < 1024) ) {
                    node.tle2 = msg.tle2 = msg.tle2.trim();
                }
            }

            // Initialize a satellite record
            var satrec;
            try {
                satrec = satellite.twoline2satrec(node.tle1, node.tle2);
            } catch (e) {
                node.warn("Cannot decode TLE data: " + e.message);
                return;
            }
            if (!satrec || satrec.jdsatepoch === undefined) {
                node.warn("Invalid TLE data for: " + node.satid);
                return;
            }

            if (msg.payload && typeof (msg.payload) === 'number') {
                // Single timestamp
                satellites = createSatObject(node.satid, satrec, msg.payload);
            }
            else if (msg.payload && Array.isArray(msg.payload) && msg.payload.length) {
                // Array of timestamps
                var ok = true;
                msg.payload.forEach(function (t, i) {
                    if (typeof t === "number") {
                        var obj = createSatObject(node.satid + '-' + i, satrec, t);
                        if (obj) satellites.push(obj);
                    }
                    else { ok = false; }
                });
                if (!ok) { satellites = createSatObject(node.satid, satrec, Date.now()); }
            } else {
                // No payload - so now
                satellites = createSatObject(node.satid, satrec, Date.now());
            }

            msg.payload = satellites || [];
            node.send(msg);
        });
    }
    RED.nodes.registerType("tle", TLENode);


    /*
		Satellite Node
		User has selected from a pre-defined list of known satellites
	*/
    function SatelliteNode(config) {
        RED.nodes.createNode(this, config);
        this.sattype = config.sattype || '';
        this.satid = config.satid || '';

        var node = this;

        let noradData;

        function loadRemoteTLEData (type) {
            return new Promise(function(resolve, reject) {
                if (!noradData) {
                    parseTLEFile('https://celestrak.org/NORAD/elements/' + type + '.txt')
                        .then(function(data) {
                            var sat = {};
                            for (var i = 0; i < data.length; i++) {
                                // retrieve the requested satellite data
                                if (data[i].name === node.satid) {
                                    sat = data[i];
                                    break;
                                }
                            }
                            noradData = sat;
                            resolve(sat);
                        })
                        .catch(function(err) {
                            reject(err);
                        })
                } else {
                    resolve(noradData);
                }
            })
        }

        this.on('input', function (msg) {
            var satellites = [];

            // GET TLE Data for the Satellite
            loadRemoteTLEData(node.sattype)
                .then(function(sat) {
                    if (!sat || !sat.tle1 || !sat.tle2) {
                        node.warn("TLE data not found for: " + node.satid);
                        return;
                    }
                    var satrec;
                    try {
                        satrec = satellite.twoline2satrec(sat.tle1, sat.tle2);
                    }
                    catch(e) {
                        node.warn("Cannot decode TLE data for " + node.satid + ": " + e.message);
                        return;
                    }
                    if (!satrec || satrec.jdsatepoch === undefined) {
                        node.warn("Invalid TLE data for: " + node.satid);
                        return;
                    }
                    if (msg.payload && typeof (msg.payload) === 'number') {
                        // Single timestamp
                        satellites = createSatObject(node.satid, satrec, msg.payload);
                    } else if (msg.payload && typeof (msg.payload) === 'object' && msg.payload.length) {
                        // Array of timestamps
                        msg.payload.forEach(function (t, i) {
                            var obj = createSatObject(node.satid + '-' + i, satrec, t);
                            if (obj) satellites.push(obj);
                        });
                    } else {
                        satellites = createSatObject(node.satid, satrec, Date.now());
                    }
                    msg.payload = satellites || [];
                    node.send(msg);
                })
                .catch(function(err) {
                    node.warn("Failed to load TLE data: " + err.message);
                });

            // Initialize a satellite record
            // var satrec = satellite.twoline2satrec(node.tle1, node.tle2);
            //
            // if (msg.payload && typeof (msg.payload) === 'number') {
            // 	// Single timestamp
            // 	satellites = createSatObject(node.satid, satrec, msg.payload);
            // } else if (msg.payload && typeof (msg.payload) === 'object' && msg.payload.length) {
            // 	// Array of timestamps
            // 	msg.payload.forEach(function (t, i) {
            // 		satellites.push(createSatObject(node.satid + '-' + i, satrec, t));
            // 	});
            // }
            //
            // msg.payload = satellites;
            // node.send(msg);
        });
    }
    RED.nodes.registerType("satellite", SatelliteNode);


    function TimeArrayNode(config) {
        RED.nodes.createNode(this, config);

        this.minus = (config.minus < 0) ? 0 : config.minus;
        this.minus = this.minus * 60 * 1000; // convert values form minutes to milliseconds

        this.plus = (config.plus < 0) ? 0 : config.plus;
        this.plus = this.plus * 60 * 1000; // convert values form minutes to milliseconds

        this.samples = (config.samples < 1) ? 1 : config.samples;

        var node = this;

        node.on('input', function (msg) {
            var times = [];
            if (node.samples < 1) { node.samples = 1; }
            var t = parseInt(msg.payload),
                t0 = t - node.minus,
                t1 = t + node.plus,
                delta = (t1 - t0 + 1) / node.samples;

            for (var i = 0; i <= node.samples; i++) {
                var time = t0 + i * delta;
                times.push(parseInt(time));
            }

            msg.payload = times;
            node.send(msg);
        });
    }
    RED.nodes.registerType("timearray", TimeArrayNode);


    function EarthNode(config) {
        RED.nodes.createNode(this, config);
        var io;
        if (!io) {
            var fullPath = path.posix.join(RED.settings.httpNodeRoot, 'earth', 'socket');
            io = sockjs.createServer({ prefix: fullPath });
            io.installHandlers(RED.server);
            io.on("connection", (socket) => {
                socket.setMaxListeners(0);
                node.status({
                    fill: "green",
                    shape: "dot",
                    text: "connected "
                });

                function emit(msg) {
                    socket.write(JSON.stringify(msg.payload));
                }

                node.on('input', emit);

                socket.on('disconnect', function () {
                    node.removeListener("input", emit);
                    node.status({
                        fill: "green",
                        shape: "ring",
                        text: "connected " + socket.engine.clientsCount
                    });
                });

                node.on('close', function () {
                    node.status({});
                    socket.disconnect(true);
                });
            });
        }
        var node = this;

        RED.httpNode.use("/earth", express.static(__dirname + '/satellites'));

        node.status({});
        //socket.on('connection', onConnection);
    }
    RED.nodes.registerType("earth", EarthNode);
};
