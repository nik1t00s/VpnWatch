"""Local trusted TLS fixture. Never contacts external websites."""
from datetime import datetime,timedelta,timezone
import json
from pathlib import Path
import socketserver
import ssl
import sys
import threading
from cryptography import x509
from cryptography.x509.oid import NameOID
from cryptography.hazmat.primitives import hashes,serialization
from cryptography.hazmat.primitives.asymmetric import rsa

def certificate(directory):
    key=rsa.generate_private_key(public_exponent=65537,key_size=2048)
    name=x509.Name([x509.NameAttribute(NameOID.COMMON_NAME,'VpnWatch local fixture')]);now=datetime.now(timezone.utc)
    cert=x509.CertificateBuilder().subject_name(name).issuer_name(name).public_key(key.public_key()).serial_number(x509.random_serial_number()).not_valid_before(now-timedelta(minutes=5)).not_valid_after(now+timedelta(days=2)).add_extension(x509.BasicConstraints(ca=True,path_length=None),critical=True).add_extension(x509.SubjectAlternativeName([x509.DNSName('localhost')]),critical=False).add_extension(x509.KeyUsage(True,False,True,False,False,True,True,False,False),critical=True).add_extension(x509.SubjectKeyIdentifier.from_public_key(key.public_key()),critical=False).add_extension(x509.AuthorityKeyIdentifier.from_issuer_public_key(key.public_key()),critical=False).sign(key,hashes.SHA256())
    directory.mkdir(parents=True,exist_ok=True);cert_file=directory/'local-ca.pem';key_file=directory/'local-key.pem'
    cert_file.write_bytes(cert.public_bytes(serialization.Encoding.PEM));key_file.write_bytes(key.private_bytes(serialization.Encoding.PEM,serialization.PrivateFormat.PKCS8,serialization.NoEncryption()))
    return cert_file,key_file

def main():
    directory=Path(sys.argv[1]);cert,key=certificate(directory)
    context=ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER);context.load_cert_chain(cert,key)
    available=threading.Event();available.set();lock=threading.Lock()
    def emit(value):
        with lock:print(json.dumps(value),flush=True)
    class Handler(socketserver.BaseRequestHandler):
        def handle(self):
            emit({'event':'probe'})
            if not available.is_set():return
            try:
                self.request.settimeout(3)
                with context.wrap_socket(self.request,server_side=True):emit({'event':'handshake'})
            except OSError:pass
    class Server(socketserver.ThreadingTCPServer):
        daemon_threads=True;allow_reuse_address=True
    server=Server(('127.0.0.1',0),Handler);threading.Thread(target=server.serve_forever,daemon=True).start()
    emit({'port':server.server_address[1],'certificate':str(cert)})
    try:
        for line in sys.stdin:
            command=json.loads(line)
            if 'available' in command:
                available.set() if command['available'] else available.clear();emit({'available':available.is_set()})
            if command.get('stop'):break
    finally:server.shutdown();server.server_close()

if __name__=='__main__':main()

