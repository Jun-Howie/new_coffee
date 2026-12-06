"""Create an account interactively; no default credentials or plaintext files."""
import argparse
from getpass import getpass
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'src'))
from coffee_helper.config import ROOT
from coffee_helper.auth import AuthStore


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('username')
    parser.add_argument('--replace', action='store_true', help='Replace password and revoke existing sessions')
    parser.add_argument('--password-stdin', action='store_true', help='Read one password line from stdin')
    args = parser.parse_args()
    password = sys.stdin.readline().rstrip('\r\n') if args.password_stdin else getpass('Password (12–256 characters): ')
    if not args.password_stdin and password != getpass('Confirm password: '):
        parser.error('Passwords do not match')
    try:
        AuthStore(ROOT).add_user(args.username, password, replace=args.replace)
    except ValueError as exc:
        parser.error(str(exc))
    print('Account ready. No plaintext password was saved.')


if __name__ == '__main__':
    main()
