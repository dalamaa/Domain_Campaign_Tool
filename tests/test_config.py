class TestConfig:
    TESTING = True
    SECRET_KEY = 'test-only-secret-key'
    SQLALCHEMY_DATABASE_URI = 'sqlite:///:memory:'
    SQLALCHEMY_TRACK_MODIFICATIONS = False
