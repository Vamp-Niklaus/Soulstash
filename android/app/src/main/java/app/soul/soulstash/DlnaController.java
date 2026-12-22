package app.soul.soulstash;

import android.content.Context;
import android.net.wifi.WifiManager;
import android.util.Log;

import org.w3c.dom.Document;
import org.w3c.dom.Element;
import org.w3c.dom.NodeList;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.DatagramPacket;
import java.net.DatagramSocket;
import java.net.HttpURLConnection;
import java.net.InetAddress;
import java.net.SocketTimeoutException;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

import javax.xml.parsers.DocumentBuilderFactory;

/**
 * Zero-dependency pure-Java SSDP + UPnP AVTransport:1 / RenderingControl:1 controller.
 * Discovers Samsung, LG, Sony, Fire TV, Kodi, VLC, and generic DLNA smart TVs on Wi-Fi.
 */
public class DlnaController {
    private static final String TAG = "DlnaController";
    private static final String SSDP_ADDR = "239.255.255.250";
    private static final int SSDP_PORT = 1900;
    private static final Pattern LOCATION_HDR = Pattern.compile("(?im)^LOCATION\\s*:\\s*(\\S+)");
    private static final Pattern USN_HDR = Pattern.compile("(?im)^USN\\s*:\\s*(\\S+)");

    public static class Device {
        public final String id;
        public final String name;
        public final String manufacturer;
        public final String location;
        public final String avTransportUrl;
        public final String renderingControlUrl;

        public Device(String id, String name, String manufacturer, String location, String avTransportUrl, String renderingControlUrl) {
            this.id = id;
            this.name = name;
            this.manufacturer = manufacturer;
            this.location = location;
            this.avTransportUrl = avTransportUrl;
            this.renderingControlUrl = renderingControlUrl;
        }
    }

    public static class Status {
        public final String state; // playing | paused | buffering | idle | ended
        public final double position;
        public final double duration;

        public Status(String state, double position, double duration) {
            this.state = state;
            this.position = position;
            this.duration = duration;
        }
    }

    private final Context context;
    private final Map<String, Device> devices = new ConcurrentHashMap<>();
    private volatile Device activeDevice = null;

    public DlnaController(Context context) {
        this.context = context.getApplicationContext();
    }

    public Device getDevice(String id) {
        return id == null ? null : devices.get(id);
    }

    public Device getActiveDevice() {
        return activeDevice;
    }

    public void setActiveDevice(Device device) {
        this.activeDevice = device;
    }

    public List<Device> discover(int timeoutMs) {
        WifiManager.MulticastLock lock = null;
        DatagramSocket socket = null;
        Map<String, String> foundLocations = new HashMap<>();
        try {
            WifiManager wm = (WifiManager) context.getSystemService(Context.WIFI_SERVICE);
            if (wm != null) {
                lock = wm.createMulticastLock("soulstash_ssdp");
                lock.setReferenceCounted(false);
                lock.acquire();
            }

            socket = new DatagramSocket();
            socket.setBroadcast(true);
            socket.setSoTimeout(350);

            String[] targets = new String[] {
                "urn:schemas-upnp-org:device:MediaRenderer:1",
                "urn:schemas-upnp-org:service:AVTransport:1"
            };
            InetAddress group = InetAddress.getByName(SSDP_ADDR);
            for (String st : targets) {
                String msg = "M-SEARCH * HTTP/1.1\r\n"
                    + "HOST: " + SSDP_ADDR + ":" + SSDP_PORT + "\r\n"
                    + "MAN: \"ssdp:discover\"\r\n"
                    + "MX: 2\r\n"
                    + "ST: " + st + "\r\n\r\n";
                byte[] bytes = msg.getBytes(StandardCharsets.US_ASCII);
                socket.send(new DatagramPacket(bytes, bytes.length, group, SSDP_PORT));
            }

            long deadline = System.currentTimeMillis() + Math.max(1200, Math.min(timeoutMs, 5000));
            byte[] buf = new byte[4096];
            while (System.currentTimeMillis() < deadline) {
                try {
                    DatagramPacket pkt = new DatagramPacket(buf, buf.length);
                    socket.receive(pkt);
                    String resp = new String(pkt.getData(), 0, pkt.getLength(), StandardCharsets.UTF_8);
                    Matcher locM = LOCATION_HDR.matcher(resp);
                    if (!locM.find()) continue;
                    String location = locM.group(1).trim();
                    Matcher usnM = USN_HDR.matcher(resp);
                    String id = usnM.find() ? usnM.group(1).trim() : location;
                    if (!foundLocations.containsKey(location)) {
                        foundLocations.put(location, id);
                    }
                } catch (SocketTimeoutException ignored) {
                    // Continue polling until deadline
                }
            }
        } catch (Exception e) {
            Log.w(TAG, "SSDP discovery error: " + e.getMessage());
        } finally {
            if (socket != null) {
                try { socket.close(); } catch (Exception ignored) {}
            }
            if (lock != null && lock.isHeld()) {
                try { lock.release(); } catch (Exception ignored) {}
            }
        }

        Set<String> seenIds = new HashSet<>();
        List<Device> result = new ArrayList<>();
        for (Map.Entry<String, String> entry : foundLocations.entrySet()) {
            Device parsed = fetchDescription(entry.getKey(), entry.getValue());
            if (parsed != null && !seenIds.contains(parsed.avTransportUrl)) {
                seenIds.add(parsed.avTransportUrl);
                devices.put(parsed.id, parsed);
                result.add(parsed);
            }
        }
        return result;
    }

    private Device fetchDescription(String location, String fallbackId) {
        HttpURLConnection conn = null;
        try {
            conn = (HttpURLConnection) new URL(location).openConnection();
            conn.setConnectTimeout(2500);
            conn.setReadTimeout(2500);
            conn.setRequestMethod("GET");
            if (conn.getResponseCode() != 200) return null;
            byte[] xmlBytes = readAll(conn.getInputStream());
            Document doc = DocumentBuilderFactory.newInstance().newDocumentBuilder()
                .parse(new ByteArrayInputStream(xmlBytes));
            doc.getDocumentElement().normalize();

            String friendlyName = firstTagText(doc, "friendlyName");
            String manufacturer = firstTagText(doc, "manufacturer");
            String udn = firstTagText(doc, "UDN");
            String id = "dlna:" + (udn.isEmpty() ? fallbackId : udn);

            String avTransport = "";
            String renderingControl = "";
            NodeList services = doc.getElementsByTagName("service");
            for (int i = 0; i < services.getLength(); i++) {
                Element svc = (Element) services.item(i);
                String type = childText(svc, "serviceType");
                String control = childText(svc, "controlURL");
                if (control.isEmpty()) continue;
                String abs = new URL(new URL(location), control).toString();
                if (type.contains("AVTransport")) avTransport = abs;
                else if (type.contains("RenderingControl")) renderingControl = abs;
            }
            if (avTransport.isEmpty()) return null;
            if (friendlyName.isEmpty()) friendlyName = "Smart TV (DLNA)";
            return new Device(id, friendlyName, manufacturer, location, avTransport, renderingControl);
        } catch (Exception e) {
            return null;
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    public boolean loadAndPlay(Device dev, String mediaUrl, String title, String mimeType, double startSec) throws Exception {
        this.activeDevice = dev;
        String safeMime = (mimeType == null || mimeType.isEmpty())
            ? (mediaUrl.toLowerCase(Locale.ROOT).contains(".m3u8") ? "application/x-mpegURL" : "video/mp4")
            : mimeType;
        String safeTitle = xmlEscape(title == null || title.isEmpty() ? "Soulstash" : title);
        String safeUrl = xmlEscape(mediaUrl);
        String didl = "<DIDL-Lite xmlns=\"urn:schemas-upnp-org:metadata-1-0/DIDL-Lite/\" "
            + "xmlns:dc=\"http://purl.org/dc/elements/1.1/\" "
            + "xmlns:upnp=\"urn:schemas-upnp-org:metadata-1-0/upnp/\">"
            + "<item id=\"0\" parentID=\"-1\" restricted=\"1\">"
            + "<dc:title>" + safeTitle + "</dc:title>"
            + "<upnp:class>object.item.videoItem.movie</upnp:class>"
            + "<res protocolInfo=\"http-get:*:" + xmlEscape(safeMime) + ":*\">" + safeUrl + "</res>"
            + "</item></DIDL-Lite>";

        String setUriBody = "<u:SetAVTransportURI xmlns:u=\"urn:schemas-upnp-org:service:AVTransport:1\">"
            + "<InstanceID>0</InstanceID>"
            + "<CurrentURI>" + safeUrl + "</CurrentURI>"
            + "<CurrentURIMetaData>" + xmlEscape(didl) + "</CurrentURIMetaData>"
            + "</u:SetAVTransportURI>";
        soapCall(dev.avTransportUrl, "urn:schemas-upnp-org:service:AVTransport:1#SetAVTransportURI", setUriBody);

        String playBody = "<u:Play xmlns:u=\"urn:schemas-upnp-org:service:AVTransport:1\">"
            + "<InstanceID>0</InstanceID><Speed>1</Speed></u:Play>";
        soapCall(dev.avTransportUrl, "urn:schemas-upnp-org:service:AVTransport:1#Play", playBody);

        if (startSec >= 2.0) {
            try {
                Thread.sleep(700);
                seek(startSec);
            } catch (Exception ignored) {}
        }
        return true;
    }

    public void play() throws Exception {
        Device dev = activeDevice;
        if (dev == null) return;
        soapCall(dev.avTransportUrl, "urn:schemas-upnp-org:service:AVTransport:1#Play",
            "<u:Play xmlns:u=\"urn:schemas-upnp-org:service:AVTransport:1\"><InstanceID>0</InstanceID><Speed>1</Speed></u:Play>");
    }

    public void pause() throws Exception {
        Device dev = activeDevice;
        if (dev == null) return;
        soapCall(dev.avTransportUrl, "urn:schemas-upnp-org:service:AVTransport:1#Pause",
            "<u:Pause xmlns:u=\"urn:schemas-upnp-org:service:AVTransport:1\"><InstanceID>0</InstanceID></u:Pause>");
    }

    public void stop() {
        Device dev = activeDevice;
        if (dev == null) return;
        try {
            soapCall(dev.avTransportUrl, "urn:schemas-upnp-org:service:AVTransport:1#Stop",
                "<u:Stop xmlns:u=\"urn:schemas-upnp-org:service:AVTransport:1\"><InstanceID>0</InstanceID></u:Stop>");
        } catch (Exception ignored) {}
    }

    public void seek(double seconds) throws Exception {
        Device dev = activeDevice;
        if (dev == null) return;
        String target = formatHms(Math.max(0, seconds));
        soapCall(dev.avTransportUrl, "urn:schemas-upnp-org:service:AVTransport:1#Seek",
            "<u:Seek xmlns:u=\"urn:schemas-upnp-org:service:AVTransport:1\">"
                + "<InstanceID>0</InstanceID><Unit>REL_TIME</Unit><Target>" + target + "</Target></u:Seek>");
    }

    public void setVolume(int vol0to100) throws Exception {
        Device dev = activeDevice;
        if (dev == null || dev.renderingControlUrl == null || dev.renderingControlUrl.isEmpty()) return;
        int clamped = Math.max(0, Math.min(100, vol0to100));
        soapCall(dev.renderingControlUrl, "urn:schemas-upnp-org:service:RenderingControl:1#SetVolume",
            "<u:SetVolume xmlns:u=\"urn:schemas-upnp-org:service:RenderingControl:1\">"
                + "<InstanceID>0</InstanceID><Channel>Master</Channel><DesiredVolume>" + clamped + "</DesiredVolume></u:SetVolume>");
    }

    public Status queryStatus() {
        Device dev = activeDevice;
        if (dev == null) return new Status("idle", 0, 0);
        try {
            String transportXml = soapCall(dev.avTransportUrl, "urn:schemas-upnp-org:service:AVTransport:1#GetTransportInfo",
                "<u:GetTransportInfo xmlns:u=\"urn:schemas-upnp-org:service:AVTransport:1\"><InstanceID>0</InstanceID></u:GetTransportInfo>");
            String rawState = extractXmlTag(transportXml, "CurrentTransportState").toUpperCase(Locale.ROOT);
            String state = "idle";
            if ("PLAYING".equals(rawState)) state = "playing";
            else if ("PAUSED_PLAYBACK".equals(rawState)) state = "paused";
            else if ("TRANSITIONING".equals(rawState)) state = "buffering";
            else if ("STOPPED".equals(rawState)) state = "ended";

            String posXml = soapCall(dev.avTransportUrl, "urn:schemas-upnp-org:service:AVTransport:1#GetPositionInfo",
                "<u:GetPositionInfo xmlns:u=\"urn:schemas-upnp-org:service:AVTransport:1\"><InstanceID>0</InstanceID></u:GetPositionInfo>");
            double pos = parseHms(extractXmlTag(posXml, "RelTime"));
            double dur = parseHms(extractXmlTag(posXml, "TrackDuration"));
            return new Status(state, pos, dur);
        } catch (Exception e) {
            return new Status("idle", 0, 0);
        }
    }

    private String soapCall(String url, String soapAction, String body) throws Exception {
        String envelope = "<?xml version=\"1.0\" encoding=\"utf-8\"?>"
            + "<s:Envelope xmlns:s=\"http://schemas.xmlsoap.org/soap/envelope/\" s:encodingStyle=\"http://schemas.xmlsoap.org/soap/encoding/\">"
            + "<s:Body>" + body + "</s:Body></s:Envelope>";
        byte[] payload = envelope.getBytes(StandardCharsets.UTF_8);
        HttpURLConnection conn = (HttpURLConnection) new URL(url).openConnection();
        try {
            conn.setConnectTimeout(4000);
            conn.setReadTimeout(5000);
            conn.setRequestMethod("POST");
            conn.setDoOutput(true);
            conn.setRequestProperty("Content-Type", "text/xml; charset=\"utf-8\"");
            conn.setRequestProperty("SOAPAction", "\"" + soapAction + "\"");
            conn.setFixedLengthStreamingMode(payload.length);
            try (OutputStream out = conn.getOutputStream()) {
                out.write(payload);
            }
            int code = conn.getResponseCode();
            InputStream in = (code >= 200 && code < 400) ? conn.getInputStream() : conn.getErrorStream();
            String resp = in != null ? new String(readAll(in), StandardCharsets.UTF_8) : "";
            if (code >= 400) throw new IllegalStateException("DLNA HTTP " + code);
            return resp;
        } finally {
            conn.disconnect();
        }
    }

    private static byte[] readAll(InputStream in) throws Exception {
        try {
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            byte[] buf = new byte[4096];
            int n;
            while ((n = in.read(buf)) != -1) out.write(buf, 0, n);
            return out.toByteArray();
        } finally {
            try { in.close(); } catch (Exception ignored) {}
        }
    }

    private static String firstTagText(Document doc, String tag) {
        NodeList list = doc.getElementsByTagName(tag);
        if (list == null || list.getLength() == 0) return "";
        String t = list.item(0).getTextContent();
        return t == null ? "" : t.trim();
    }

    private static String childText(Element parent, String tag) {
        NodeList list = parent.getElementsByTagName(tag);
        if (list == null || list.getLength() == 0) return "";
        String t = list.item(0).getTextContent();
        return t == null ? "" : t.trim();
    }

    private static String extractXmlTag(String xml, String tag) {
        if (xml == null) return "";
        Matcher m = Pattern.compile("<" + tag + "[^>]*>(.*?)</" + tag + ">", Pattern.CASE_INSENSITIVE | Pattern.DOTALL).matcher(xml);
        return m.find() ? m.group(1).trim() : "";
    }

    private static String xmlEscape(String s) {
        if (s == null) return "";
        return s.replace("&", "&amp;")
            .replace("<", "&lt;")
            .replace(">", "&gt;")
            .replace("\"", "&quot;")
            .replace("'", "&apos;");
    }

    private static String formatHms(double seconds) {
        long s = Math.max(0, Math.round(seconds));
        long h = s / 3600;
        long m = (s % 3600) / 60;
        long sec = s % 60;
        return String.format(Locale.US, "%02d:%02d:%02d", h, m, sec);
    }

    private static double parseHms(String text) {
        if (text == null || text.isEmpty() || text.contains("NOT_IMPLEMENTED")) return 0;
        String[] parts = text.split(":");
        if (parts.length != 3) return 0;
        try {
            return Long.parseLong(parts[0].trim()) * 3600.0
                + Long.parseLong(parts[1].trim()) * 60.0
                + Double.parseDouble(parts[2].trim());
        } catch (NumberFormatException e) {
            return 0;
        }
    }
}
